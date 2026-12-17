import { invoke, isTauri } from "@tauri-apps/api/core";
import { SessionMedia, type SessionMediaState } from "./sessionMedia";
import {
  EncoderMonitor,
  prioritizeEfficientEncoders,
  type EncoderReport,
} from "./videoEncoder";
import { transferChannelLabel, type TransferKind } from "./mediaTransfer";
import {
  AdaptiveStream,
  feedbackTimeoutMs,
  type StreamCeiling,
} from "./adaptiveStream";
import {
  ClipboardClient,
  clipboardCapability,
  clipboardPrefix,
  clipboardFrame,
  clipboardError,
  clipboardTextError,
  readClipboardRequest,
  type ClipboardAction,
  type ClipboardRequest,
} from "./clipboard";
import {
  cursorModeFrame,
  displayControlMessage,
  extendedInputCapabilities,
  inputControlRequest,
  inviteKeys,
  legacyStreamQualityModes,
  normalizeSignalUrl,
  maxDisplayMessageLength,
  remoteInput,
  serverMessage,
  signalCrypto,
  sameStreamFormat,
  streamControlMessage,
  streamFormat,
  streamFormatFrame,
  streamQualityMode,
  turnTiersProtocol,
  type RemoteInput,
  type Role,
  type Signal,
  type SignalEpoch,
  type StreamControlMessage,
  type StreamFormat,
  type StreamOptions,
  type StreamQualityMode,
  type StreamStats,
  type TurnTiers,
} from "./protocol";
import {
  readHostVideoStats,
  readStreamStats,
  type InboundVideoSample,
  type OutboundVideoSample,
} from "./streamStats";
import {
  availableWindowsCaptureFormats,
  captureWindowsDesktop,
  defaultWindowsCaptureFormat,
  type WindowsDesktopCapture,
} from "./desktopCapture";

type Phase =
  | "connecting"
  | "waiting"
  | "waitingApproval"
  | "approval"
  | "negotiating"
  | "fallback"
  | "connected"
  | "ended";
type RetryEpoch = Extract<Signal, { type: "retry" }>["epoch"];
type WireCandidate = Extract<Signal, { type: "candidate" }>["candidate"];
export interface AssistanceSnapshot extends SessionMediaState {
  encoder?: EncoderReport;
  role: Role;
  phase: Phase;
  path: "direct" | "relay" | null;
  stream: MediaStream | null;
  expiresAt: number | null;
  turn: boolean;
  canControl: boolean;
  control: boolean;
  clipboardAvailable: boolean;
  extendedInput: boolean;
  controlRequested: boolean;
  channelReady: boolean;
  qualityMode: StreamQualityMode | null;
  qualityPending: StreamQualityMode | null;
  qualityRejected: boolean;
  streamOptions?: StreamOptions | null;
  formatPending?: StreamFormat | null;
  formatRejected?: boolean;
  stats: StreamStats | null;
  error: string | null;
}

export interface AssistanceConnectOptions {
  server: string;
  invite: string;
  accessToken?: string;
  room?: string;
  ticket?: string;
  unattendedRequestId?: string;
}

const SIGNAL_TIMEOUT = 10_000;
const DIRECT_TIMEOUT = 5_000;
const FIRST_RELAY_TIMEOUT = 10_000;
const NEGOTIATION_TIMEOUT = 20_000;
const MAX_PENDING = 5 * 60_000;
const MAX_SESSION = 60 * 60_000;
const CONTROL_CHANNEL = "remote-assistance-input-v1";
const STREAM_SYNC = "stream-sync-v1";
const POINTER_INTERVAL_MS = 12;
const QUALITY_CAPS = {
  "1m": 1_000_000,
  "2m": 2_000_000,
  "4m": 4_000_000,
  "8m": 8_000_000,
  "12m": 12_000_000,
  "20m": 20_000_000,
  "30m": 30_000_000,
} as const;
const hasTurn = (servers: RTCIceServer[]) =>
  servers.some(({ urls }) => [urls].flat().some((url) => /^turns?:/.test(url)));
const candidateMatchesEpoch = (candidate: string, epoch: SignalEpoch) => {
  if (candidate === "") return true;
  const type = /^candidate:\S+(?:\s+\S+){5}\s+typ\s+(host|srflx|prflx|relay)\b/i
    .exec(candidate)?.[1]
    ?.toLowerCase();
  return type !== undefined && (type === "relay") === (epoch !== 0);
};

export async function selectedPath(
  peer: RTCPeerConnection,
): Promise<AssistanceSnapshot["path"]> {
  return readStreamStats(await peer.getStats()).path;
}

export function orderVideoCodecs(codecs: RTCRtpCodec[]): RTCRtpCodec[] {
  const primary: { codec: RTCRtpCodec; score: number; index: number }[] = [];
  const auxiliary: RTCRtpCodec[] = [];
  codecs.forEach((codec, index) => {
    const mime = codec.mimeType.toLowerCase();
    if (/^video\/(?:rtx|red|ulpfec|flexfec)/.test(mime)) {
      auxiliary.push(codec);
      return;
    }
    let score = 10;
    if (mime === "video/h264") {
      const fmtp = (codec.sdpFmtpLine ?? "").toLowerCase();
      score = 100;
      if (fmtp.includes("packetization-mode=1")) score += 20;
      if (fmtp.includes("profile-level-id=42e0")) score += 15;
      else if (fmtp.includes("profile-level-id=4d")) score += 10;
      else if (fmtp.includes("profile-level-id=64")) score += 8;
    } else if (mime === "video/vp9") {
      score = 60;
    } else if (mime === "video/av1") {
      score = 50;
    } else if (mime === "video/vp8") {
      score = 40;
    }
    primary.push({ codec, score, index });
  });
  primary.sort((a, b) => b.score - a.score || a.index - b.index);
  return [...primary.map((item) => item.codec), ...auxiliary];
}

async function preferHardwareVideoCodecs(
  peer: RTCPeerConnection,
  track: MediaStreamTrack,
  native: WindowsDesktopCapture | undefined,
  mode: StreamQualityMode,
) {
  if (
    typeof RTCRtpSender === "undefined" ||
    typeof RTCRtpSender.getCapabilities !== "function" ||
    typeof peer.getTransceivers !== "function"
  )
    return;
  const capabilities = RTCRtpSender.getCapabilities("video");
  if (!capabilities?.codecs.length) return;
  const settings = track.getSettings?.();
  const ordered = await prioritizeEfficientEncoders(
    orderVideoCodecs(capabilities.codecs),
    {
      width: native?.width ?? settings?.width ?? 1280,
      height: native?.height ?? settings?.height ?? 720,
      framerate: native?.format?.fps ?? settings?.frameRate ?? 30,
      bitrate: mode === "auto" ? 8_000_000 : QUALITY_CAPS[mode],
    },
  );
  for (const transceiver of peer.getTransceivers()) {
    if (
      transceiver.sender?.track?.kind === "video" &&
      typeof transceiver.setCodecPreferences === "function"
    ) {
      try {
        transceiver.setCodecPreferences(ordered);
      } catch {
        // Ignore if the platform rejects explicit codec ordering.
      }
    }
  }
}

export function tuneVideoBitrateSdp(sdp: string): string {
  if (!sdp.includes("m=video ") || !sdp.includes("a=fmtp:")) return sdp;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const videoPayloads = new Set<string>();
  let inVideo = false;
  for (const line of lines) {
    if (line.startsWith("m=")) {
      inVideo = line.startsWith("m=video ");
      continue;
    }
    if (!inVideo) continue;
    const rtpmap = /^a=rtpmap:(\d+)\s+(?:H264|VP8|VP9|AV1)\//i.exec(line);
    if (rtpmap) videoPayloads.add(rtpmap[1]);
  }
  if (!videoPayloads.size) return sdp;
  inVideo = false;
  const updated = lines.map((line) => {
    if (line.startsWith("m=")) {
      inVideo = line.startsWith("m=video ");
      return line;
    }
    if (!inVideo) return line;
    const fmtp = /^a=fmtp:(\d+)\s+(.+)$/.exec(line);
    if (!fmtp || !videoPayloads.has(fmtp[1])) return line;
    const params = fmtp[2];
    if (
      params.includes("x-google-start-bitrate") ||
      params.includes("x-google-max-bitrate")
    )
      return line;
    const sep = params.endsWith(";") ? "" : ";";
    return `${line}${sep}x-google-start-bitrate=2500;x-google-max-bitrate=30000`;
  });
  const tuned = updated.join(eol);
  return tuned.length <= 18_000 ? tuned : sdp;
}

export async function setStreamQualityCap(
  sender: RTCRtpSender,
  mode: StreamQualityMode,
  format?: StreamFormat,
  automatic?: StreamCeiling,
) {
  const parameters = sender.getParameters();
  if (!parameters.encodings.length)
    throw new Error("No video encodings available");
  const limit = mode === "auto" ? automatic?.bitrate : QUALITY_CAPS[mode];
  for (const encoding of parameters.encodings) {
    if (limit == null) delete encoding.maxBitrate;
    else encoding.maxBitrate = Math.floor(limit / parameters.encodings.length);
    if (mode === "auto" && automatic)
      encoding.maxFramerate = Math.min(
        format?.fps ?? automatic.fps,
        automatic.fps,
      );
    else delete encoding.maxFramerate;
  }
  if (format) {
    parameters.degradationPreference =
      format.resolution === "original"
        ? "maintain-resolution"
        : format.fps >= 60
          ? "maintain-framerate"
          : "balanced";
  }
  await sender.setParameters(parameters);
}

export class RemoteAssistanceSession {
  private readonly media: SessionMedia;
  private mediaV1 = false;
  private snapshot: AssistanceSnapshot;
  private socket?: WebSocket;
  private cipher?: ReturnType<typeof signalCrypto>;
  private peer?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private capture?: MediaStream;
  private nativeCapture?: WindowsDesktopCapture;
  private displayAnnounced?: RTCDataChannel;
  private displayRejected = false;
  private resumeAfterDisplay = false;
  private displaySwitch?: object;
  private lastDisplaySwitch = -Infinity;
  private unattendedRequestId?: string;
  private unattendedControlAttempted = false;
  private iceServers: RTCIceServer[] = [];
  private turnTiers?: TurnTiers;
  private epoch: SignalEpoch = 0;
  private retryRequested?: RetryEpoch;
  private pendingCandidates: WireCandidate[] = [];
  private outbound = Promise.resolve();
  private inbound = Promise.resolve();
  private expired?: ReturnType<typeof setTimeout>;
  private negotiating?: ReturnType<typeof setTimeout>;
  private polling?: ReturnType<typeof setInterval>;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private qualityTimer?: ReturnType<typeof setTimeout>;
  private formatTimer?: ReturnType<typeof setTimeout>;
  private optionsAnnounced = false;
  private queuedQuality?: {
    mode: StreamQualityMode;
    timer: ReturnType<typeof setTimeout>;
  };
  private requestTimer?: ReturnType<typeof setTimeout>;
  private lease?: string;
  private sender?: RTCRtpSender;
  private encoderMonitor = new EncoderMonitor();
  private preferredQuality: StreamQualityMode = "auto";
  private appliedQuality: StreamQualityMode | null = "auto";
  private qualityTask?: object;
  private qualityAnnounced = false;
  private pendingQuality: StreamControlMessage[] = [];
  private readonly adaptation = new AdaptiveStream();
  private adaptiveLimit?: StreamCeiling;
  private adapting?: Promise<void>;
  private sample?: InboundVideoSample;
  private hostVideoSample?: OutboundVideoSample;
  private statsPoll?: object;
  private statsReceivedAt = -Infinity;
  private lastStreamSync = -Infinity;
  private qualityReceivedAt = -Infinity;
  private controlRequestedAt = -Infinity;
  private capturing = false;
  private granting?: Promise<void>;
  private releasingControl?: Promise<void>;
  private sendingInput = false;
  private extendedInput = false;
  private viewerGrant = false;
  private inputQueue: {
    input: RemoteInput | ClipboardRequest;
    received: number;
  }[] = [];
  private clipboardGrant?: string;
  private lastClipboardId = 0;
  private readonly clipboard = new ClipboardClient();
  private lastMove = -Infinity;
  private stopped = false;
  private paired = false;

  constructor(
    private readonly role: Role,
    private readonly callbacks: {
      update: (snapshot: AssistanceSnapshot) => void;
    },
  ) {
    this.media = new SessionMedia(
      role === "host",
      (message) => {
        if (message === "audio-capability-v1" && role === "host") {
          const channel = this.channel;
          if (channel?.readyState !== "open") return false;
          try {
            channel.send(message);
            return true;
          } catch {
            return false;
          }
        }
        return this.sendChannel(message);
      },
      (patch) => this.update(patch),
    );
    this.snapshot = {
      role,
      phase: "connecting",
      path: null,
      stream: null,
      expiresAt: null,
      turn: false,
      canControl: false,
      control: false,
      clipboardAvailable: false,
      extendedInput: false,
      controlRequested: false,
      channelReady: false,
      qualityMode: role === "host" ? "auto" : null,
      qualityPending: null,
      qualityRejected: false,
      stats: null,
      error: null,
    };
  }

  private update(patch: Partial<AssistanceSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.callbacks.update(this.snapshot);
  }

  async connect(options: AssistanceConnectOptions) {
    if (this.stopped) return;
    if (this.role === "host" && options.room && options.ticket && isTauri())
      this.unattendedRequestId = options.unattendedRequestId;
    this.update({});
    let server: string;
    let keys: Awaited<ReturnType<typeof inviteKeys>>;
    try {
      server = normalizeSignalUrl(options.server);
    } catch {
      this.end("invalidServer");
      return;
    }
    try {
      keys = await inviteKeys(options.invite);
    } catch {
      this.end("invalidInvite");
      return;
    }
    if (this.stopped) return;
    this.cipher = signalCrypto(keys, this.role);
    let socket: WebSocket;
    try {
      socket = new WebSocket(server, turnTiersProtocol);
    } catch {
      this.end("signalUnavailable");
      return;
    }
    this.socket = socket;
    this.expired = setTimeout(
      () => this.end("signalUnavailable"),
      SIGNAL_TIMEOUT,
    );
    socket.onopen = () => {
      if (this.stopped) return;
      const accessToken =
        this.role === "host" ? options.accessToken?.trim() : undefined;
      socket.send(
        JSON.stringify({
          type: "join",
          room: options.room ?? keys.room,
          role: this.role,
          accessToken: accessToken || undefined,
          ticket: options.ticket,
        }),
      );
      socket.onopen = null;
    };
    socket.onmessage = (event) =>
      this.enqueue(async () => {
        if (typeof event.data !== "string" || event.data.length > 32_768)
          throw new Error();
        await this.receive(event.data);
      });
    socket.onclose = (event) =>
      this.enqueue(async () => {
        this.end(
          event.code === 4002
            ? "expired"
            : event.code === 4001
              ? "peerLeft"
              : "signalUnavailable",
        );
      });
  }

  private enqueue(run: () => Promise<void>) {
    this.inbound = this.inbound
      .then(async () => {
        if (!this.stopped) await run();
      })
      .catch(() => this.end("handshakeFailed"));
  }

  private async receive(raw: string) {
    const message = serverMessage.parse(JSON.parse(raw));
    switch (message.type) {
      case "error":
        this.end(
          message.code === "host_auth_required"
            ? "accessDenied"
            : message.code === "invalid_ticket"
              ? "handshakeFailed"
              : message.code === "room_unavailable" ||
                  message.code === "room_in_use"
                ? "roomUnavailable"
                : "signalUnavailable",
        );
        return;
      case "joined":
        if (this.snapshot.phase !== "connecting") throw new Error();
        this.iceServers = message.iceServers;
        this.setExpiry(message.ttlMs, MAX_PENDING);
        this.update({
          phase: this.role === "host" ? "waiting" : "waitingApproval",
          turn: hasTurn(this.iceServers),
        });
        return;
      case "peer-ready":
        if (
          this.paired ||
          !["waiting", "waitingApproval"].includes(this.snapshot.phase)
        )
          throw new Error();
        if (message.turnTiers) {
          if (this.socket?.protocol !== turnTiersProtocol) throw new Error();
          this.turnTiers = message.turnTiers;
          this.update({ turn: true });
        }
        this.paired = true;
        this.setExpiry(message.ttlMs, MAX_SESSION);
        if (this.role === "viewer") this.send({ type: "hello", mediaV1: true });
        return;
      case "signal":
        if (!this.paired || !this.cipher) throw new Error();
        await this.receiveSignal(await this.cipher.open(message));
    }
  }

  private setExpiry(ttlMs: number, maxDuration: number) {
    clearTimeout(this.expired);
    const duration = Math.min(ttlMs, maxDuration);
    this.expired = setTimeout(() => this.end("expired"), duration);
    this.update({ expiresAt: Date.now() + duration });
  }

  private send(message: Signal) {
    const { cipher, socket } = this;
    this.outbound = this.outbound
      .then(async () => {
        if (this.stopped) return;
        if (!cipher || !socket || socket.readyState !== WebSocket.OPEN)
          throw new Error();
        const sealed = await cipher.seal(message);
        if (!this.stopped) socket.send(JSON.stringify(sealed));
      })
      .catch(() => this.end("signalUnavailable"));
  }

  private async receiveSignal(message: Signal) {
    if (this.stopped) return;
    if (message.type === "hello") {
      if (this.role !== "host" || this.snapshot.phase !== "waiting")
        throw new Error();
      this.mediaV1 = message.mediaV1 === true;
      this.update({ phase: "approval" });
      if (this.unattendedRequestId) void this.startShare();
      return;
    }
    if (!this.turnTiers && message.epoch === 2) throw new Error();
    if (message.type === "retry") {
      if (this.role !== "host" || !this.peer) throw new Error();
      if (message.epoch < this.epoch) return;
      if (message.epoch !== this.epoch || this.nextEpoch() === undefined)
        throw new Error();
      await this.retry();
      return;
    }
    if (message.epoch < this.epoch) return;
    if (message.type === "candidate") {
      if (
        message.epoch !== this.epoch ||
        !this.peer?.remoteDescription ||
        (this.turnTiers &&
          !candidateMatchesEpoch(message.candidate.candidate, message.epoch)) ||
        ++this.candidateCount > 128
      )
        throw new Error();
      await this.peer.addIceCandidate(message.candidate);
      return;
    }
    if (
      this.turnTiers &&
      message.description.sdp
        .split(/\r?\n/)
        .some(
          (line) =>
            line.startsWith("a=candidate:") &&
            !candidateMatchesEpoch(line.slice(2), message.epoch),
        )
    )
      throw new Error();
    if (this.role === "viewer") {
      if (
        message.description.type !== "offer" ||
        (message.epoch === 0
          ? this.peer || this.snapshot.phase !== "waitingApproval"
          : !this.peer || message.epoch !== this.nextEpoch())
      )
        throw new Error();
      const peer = this.openPeer(message.epoch);
      await peer.setRemoteDescription(message.description);
      await this.setDescription(peer, await peer.createAnswer());
      return;
    }
    if (
      !this.peer ||
      message.epoch !== this.epoch ||
      message.description.type !== "answer" ||
      this.peer.signalingState !== "have-local-offer"
    )
      throw new Error();
    await this.peer.setRemoteDescription(message.description);
  }

  async startShare() {
    if (
      this.role !== "host" ||
      this.snapshot.phase !== "approval" ||
      this.stopped ||
      this.capturing
    )
      return;
    this.capturing = true;
    try {
      const native = this.unattendedRequestId
        ? await this.openNativeCapture(this.unattendedRequestId)
        : undefined;
      const capture =
        native?.stream ??
        (await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 24, max: 30 } },
          audio: false,
        }));
      if (this.stopped) {
        void native?.stop();
        capture.getTracks().forEach((track) => track.stop());
        return;
      }
      this.capture = capture;
      this.nativeCapture = native;
      const track = capture.getVideoTracks()[0];
      if (!track || track.readyState !== "live") {
        this.end("captureFailed");
        return;
      }
      this.watchCapture(capture, track);
      await this.offer(0);
    } catch (error) {
      if (
        !this.unattendedRequestId &&
        error instanceof DOMException &&
        ["NotAllowedError", "AbortError"].includes(error.name)
      ) {
        if (!this.stopped) this.update({ error: "captureDeclined" });
      } else {
        this.end("captureFailed");
      }
    } finally {
      this.capturing = false;
    }
  }

  private async openNativeCapture(
    requestId: string,
    displayId?: string,
    format?: StreamFormat,
  ) {
    let native: WindowsDesktopCapture | undefined;
    let failed = false;
    const onFailure = () => {
      failed = true;
      if (native && this.nativeCapture === native) this.end("captureFailed");
    };
    native = format
      ? await captureWindowsDesktop(requestId, onFailure, displayId, format)
      : displayId === undefined
        ? await captureWindowsDesktop(requestId, onFailure)
        : await captureWindowsDesktop(requestId, onFailure, displayId);
    if (failed) {
      await native.stop();
      throw new Error("Desktop frame source ended");
    }
    return native;
  }

  private watchCapture(stream: MediaStream, track: MediaStreamTrack) {
    track.addEventListener(
      "ended",
      () => {
        if (this.capture === stream && !this.displaySwitch) this.end();
      },
      { once: true },
    );
  }

  private sendDisplayList(failed = false) {
    const selection = this.nativeCapture?.selection;
    if (!selection) return;
    this.displayRejected = failed;
    this.displayAnnounced = this.sendChannel(
      JSON.stringify({
        type: "display-list",
        ...selection,
        ...(failed ? { failed: true } : {}),
      }),
    )
      ? this.channel
      : undefined;
  }

  private async switchDisplay(displayId: string, format?: StreamFormat) {
    const {
      nativeCapture: previous,
      unattendedRequestId,
      peer,
      channel,
      sender,
    } = this;
    if (
      this.role !== "host" ||
      !unattendedRequestId ||
      !previous?.selection ||
      !sender ||
      peer?.connectionState !== "connected" ||
      channel?.readyState !== "open" ||
      this.displaySwitch
    ) {
      if (format && !this.displaySwitch) this.publishStreamOptions(false);
      return;
    }
    const oldId = previous.selection.selected;
    if (displayId === oldId && !format) {
      this.sendDisplayList();
      return;
    }
    const now = performance.now();
    if (
      this.qualityTask ||
      now - this.lastDisplaySwitch < 500 ||
      !previous.selection.displays.some(({ id }) => id === displayId)
    ) {
      if (format) this.publishStreamOptions(false);
      else this.sendDisplayList(true);
      return;
    }
    this.lastDisplaySwitch = now;
    const job = {};
    this.displaySwitch = job;
    this.nativeCapture = undefined;
    const current = () =>
      !this.stopped &&
      this.displaySwitch === job &&
      this.sender === sender &&
      this.peer === peer &&
      this.channel === channel &&
      peer.connectionState === "connected" &&
      channel.readyState === "open";

    const replace = async (id: string, requested?: StreamFormat) => {
      const next = await this.openNativeCapture(
        unattendedRequestId,
        id,
        requested,
      );
      const track = next.stream.getVideoTracks()[0];
      try {
        if (!current() || track?.readyState !== "live") throw new Error();
        await sender.replaceTrack(track);
        if (
          this.adaptiveLimit ||
          !sameStreamFormat(next.format, previous.format)
        ) {
          await setStreamQualityCap(
            sender,
            this.appliedQuality ?? "auto",
            next.format,
          ).then(
            () => {
              this.adaptiveLimit = undefined;
            },
            () => undefined,
          );
        }
        if (!current() || track.readyState !== "live") throw new Error();
        this.capture = next.stream;
        this.nativeCapture = next;
        this.hostVideoSample = undefined;
        this.adaptation.reset();
        this.watchCapture(next.stream, track);
      } catch (error) {
        await next.stop();
        throw error;
      }
    };

    let failed = false;
    if (format) this.update({ formatPending: format, formatRejected: false });
    try {
      await Promise.all([this.stopControl(), this.granting, this.adapting]);
      await previous.stop();
      if (!current()) throw new Error();
      try {
        if (
          format ||
          sameStreamFormat(previous.format, defaultWindowsCaptureFormat)
        ) {
          await replace(displayId, format);
        } else {
          try {
            await replace(displayId, previous.format);
          } catch (error) {
            if (!current()) throw error;
            await replace(displayId);
          }
        }
      } catch (error) {
        if (!current()) throw error;
        failed = true;
        await replace(oldId, previous.format);
      }
      if (!format) this.sendDisplayList(failed);
      this.publishStreamOptions(!format || !failed);
      // Queue the new display geometry before re-enabling input on the ordered
      // channel. A full send buffer isn't a capture failure.
      this.resumeAfterDisplay = true;
    } catch {
      if (!this.stopped) this.end("captureFailed");
      return;
    } finally {
      if (this.displaySwitch === job) this.displaySwitch = undefined;
    }
    this.refreshChannel();
    await this.granting;
  }

  private candidateCount = 0;

  private nextEpoch(): SignalEpoch | undefined {
    if (this.epoch === 0 && this.snapshot.turn) return 1;
    if (this.epoch === 1 && this.turnTiers) return 2;
  }

  private openPeer(epoch: SignalEpoch) {
    this.closePeer();
    this.epoch = epoch;
    this.retryRequested = undefined;
    this.candidateCount = 0;
    const directServers = this.iceServers.flatMap(({ urls }) => {
      const stun = [urls].flat().filter((url) => /^stuns?:/.test(url));
      return stun.length ? [{ urls: stun }] : [];
    });
    const peer = new RTCPeerConnection({
      iceServers:
        epoch === 0
          ? directServers
          : this.turnTiers
            ? [this.turnTiers[epoch - 1]]
            : this.iceServers,
      iceTransportPolicy: epoch === 0 ? "all" : "relay",
    });
    this.peer = peer;
    this.update({
      phase: epoch === 0 ? "negotiating" : "fallback",
      path: null,
      stream: null,
      error: null,
    });
    this.setNegotiationTimeout(
      peer,
      epoch === 0
        ? DIRECT_TIMEOUT
        : epoch === 1 && this.turnTiers
          ? FIRST_RELAY_TIMEOUT
          : NEGOTIATION_TIMEOUT,
    );
    peer.onicecandidate = (event) => {
      if (this.peer !== peer || !event.candidate) return;
      const candidate = {
        ...event.candidate.toJSON(),
        candidate: event.candidate.candidate,
      };
      // The remote peer must see the SDP before any candidates for this round.
      if (this.descriptionSent)
        this.send({ type: "candidate", epoch, candidate });
      else this.pendingCandidates.push(candidate);
    };
    peer.oniceconnectionstatechange = () => {
      if (this.peer !== peer) return;
      if (peer.iceConnectionState === "failed") {
        this.stopControl();
        this.resetStreamState();
        this.setNegotiationTimeout(peer, 0);
      }
    };
    peer.onconnectionstatechange = () => {
      if (this.peer !== peer) return;
      switch (peer.connectionState) {
        case "connected":
          clearTimeout(this.negotiating);
          this.retryRequested = undefined;
          this.update({
            phase: "connected",
            canControl: this.canGrantControl(),
          });
          this.refreshChannel();
          void this.pollStream(peer);
          break;
        case "failed":
          this.stopControl();
          this.resetStreamState();
          this.setNegotiationTimeout(peer, 0);
          break;
        case "disconnected":
          this.stopControl();
          this.resetStreamState();
          this.update({
            phase: epoch === 0 ? "negotiating" : "fallback",
            path: null,
            canControl: false,
          });
          this.setNegotiationTimeout(peer, 8_000);
      }
    };
    if (this.role === "viewer") {
      peer.ontrack = (event) => {
        if (this.peer === peer && event.track.kind === "audio")
          this.media.setReceiver(event.track);
        if (this.peer === peer && event.track.kind === "video") {
          this.update({
            stream: event.streams[0] ?? new MediaStream([event.track]),
          });
        }
      };
      peer.ondatachannel = (event) => {
        if (
          this.peer === peer &&
          event.channel.label === CONTROL_CHANNEL &&
          !this.channel
        )
          this.attachChannel(event.channel);
        else if (
          this.peer === peer &&
          event.channel.label === transferChannelLabel
        )
          this.media.attach(event.channel);
        else event.channel.close();
      };
    }
    this.polling = setInterval(() => void this.pollStream(peer), 2_000);
    return peer;
  }

  private descriptionSent = false;

  private async setDescription(
    peer: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ) {
    const nextDescription =
      description.type === "offer" && description.sdp
        ? { ...description, sdp: tuneVideoBitrateSdp(description.sdp) }
        : description;
    await peer.setLocalDescription(nextDescription);
    if (this.peer !== peer || this.stopped) return;
    const local = peer.localDescription;
    if (!local?.sdp || (local.type !== "offer" && local.type !== "answer"))
      throw new Error();
    this.send({
      type: "description",
      epoch: this.epoch,
      description: { type: local.type, sdp: local.sdp },
    });
    this.descriptionSent = true;
    for (const candidate of this.pendingCandidates)
      this.send({ type: "candidate", epoch: this.epoch, candidate });
    this.pendingCandidates = [];
  }

  private async offer(epoch: SignalEpoch) {
    if (!this.capture || this.stopped) return;
    const peer = this.openPeer(epoch);
    const track = this.capture.getVideoTracks()[0];
    if (!track) return this.end("captureFailed");
    this.sender = peer.addTrack(track, this.capture);
    await preferHardwareVideoCodecs(
      peer,
      track,
      this.nativeCapture,
      this.preferredQuality,
    ).catch(() => {});
    if (this.peer !== peer || this.stopped) return;
    this.attachChannel(peer.createDataChannel(CONTROL_CHANNEL));
    if (this.mediaV1 && isTauri() && /Windows/i.test(navigator.userAgent)) {
      this.media.attach(peer.createDataChannel(transferChannelLabel));
      // Older clients reject SDP with an audio section. Negotiate only with
      // capable viewers, without opening any capture device.
      if (typeof peer.addTransceiver === "function") {
        const audio = peer.addTransceiver("audio", {
          direction: "sendonly",
          streams: [this.capture],
        });
        this.media.setSender(audio.sender);
      }
    }
    await this.setDescription(peer, await peer.createOffer());
  }

  private setNegotiationTimeout(peer: RTCPeerConnection, delay: number) {
    if (this.retryRequested === this.epoch) return;
    clearTimeout(this.negotiating);
    this.negotiating = setTimeout(
      () =>
        this.enqueue(async () => {
          if (this.peer !== peer || peer.connectionState === "connected")
            return;
          if (
            this.role === "viewer" &&
            this.epoch !== 2 &&
            this.nextEpoch() !== undefined
          ) {
            this.retryRequested = this.epoch;
            this.send({ type: "retry", epoch: this.epoch });
            this.negotiating = setTimeout(() => {
              if (this.peer === peer && peer.connectionState !== "connected")
                this.end("connectionFailed");
            }, NEGOTIATION_TIMEOUT + 5_000);
            this.update({ phase: "fallback" });
          } else {
            await this.retry();
          }
        }),
      delay,
    );
  }

  private async retry() {
    const next = this.nextEpoch();
    if (this.role === "host" && next !== undefined) await this.offer(next);
    else this.end(this.snapshot.turn ? "connectionFailed" : "noRelay");
  }

  private async pollStream(peer: RTCPeerConnection) {
    if (
      this.peer !== peer ||
      peer.connectionState !== "connected" ||
      this.statsPoll
    )
      return;
    if (this.role === "host") {
      const now = performance.now();
      if (this.snapshot.stats && now - this.statsReceivedAt > feedbackTimeoutMs)
        this.update({ stats: null });
      this.adaptation.expire(now);
      this.applyAdaptiveLimit();
      // send() can throw without causing a bufferedamountlow event.
      if (this.snapshot.channelReady && this.hasPendingAnnouncements())
        this.refreshChannel();
    }
    const poll = {};
    this.statsPoll = poll;
    try {
      const report = await peer.getStats();
      if (
        this.statsPoll !== poll ||
        this.peer !== peer ||
        peer.connectionState !== "connected"
      )
        return;
      const { path, stats, sample } = readStreamStats(report, this.sample);
      if (this.role === "viewer" && this.snapshot.channelReady) {
        this.sample = sample;
        this.update({ path, stats });
        this.sendStreamFrame({ type: "stream-stats", ...stats });
        if (
          !this.snapshot.qualityMode &&
          performance.now() - this.lastStreamSync >= 4_000
        ) {
          this.lastStreamSync = performance.now();
          this.sendChannel(STREAM_SYNC);
        }
      } else {
        if (path !== this.snapshot.path) this.update({ path });
        if (
          this.role === "host" &&
          this.snapshot.channelReady &&
          !this.displaySwitch
        ) {
          const video = readHostVideoStats(
            report,
            this.nativeCapture?.framesWritten?.() ?? null,
            this.hostVideoSample,
          );
          if (video) {
            this.update({ encoder: this.encoderMonitor.read(report) });
            const { sample: hostSample, ...metrics } = video;
            this.hostVideoSample = hostSample;
            this.sendChannel(
              JSON.stringify({ type: "host-video-stats", ...metrics }),
            );
          }
        }
      }
    } catch {
      if (this.statsPoll === poll && this.role === "viewer")
        this.update({ stats: null });
    } finally {
      if (this.statsPoll === poll) this.statsPoll = undefined;
    }
  }

  private sendChannel(frame: string): boolean {
    const channel = this.channel;
    if (
      this.peer?.connectionState !== "connected" ||
      channel?.readyState !== "open" ||
      channel.bufferedAmount > 2048
    )
      return false;
    try {
      channel.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private sendStreamFrame(frame: StreamControlMessage): boolean {
    return this.sendChannel(JSON.stringify(frame));
  }

  private announceQuality(mode: StreamQualityMode, accepted: boolean) {
    this.pendingQuality = [];
    if (
      !(legacyStreamQualityModes as readonly StreamQualityMode[]).includes(mode)
    ) {
      // Older viewers need a mode they can decode before enabling the picker.
      this.pendingQuality.push({
        type: "stream-quality",
        mode: "auto",
        accepted,
      });
    }
    this.pendingQuality.push({ type: "stream-quality", mode, accepted });
    this.flushQuality();
  }

  private flushQuality() {
    while (
      this.pendingQuality.length &&
      this.sendStreamFrame(this.pendingQuality[0])
    )
      this.pendingQuality.shift();
    this.qualityAnnounced = !this.pendingQuality.length;
  }

  private hasPendingAnnouncements() {
    return (
      !this.displaySwitch &&
      (!this.qualityAnnounced ||
        !this.optionsAnnounced ||
        (this.nativeCapture?.selection &&
          this.displayAnnounced !== this.channel))
    );
  }

  private publishStreamOptions(accepted = true) {
    const capture = this.nativeCapture;
    const formats = capture?.format
      ? availableWindowsCaptureFormats(capture)
      : [];
    const current =
      capture?.format && formats.length
        ? { ...capture.format, width: capture.width, height: capture.height }
        : null;
    const options: StreamOptions = {
      type: "stream-options",
      bitrates: [...streamQualityMode.options],
      formats,
      current,
      accepted,
    };
    this.update({
      streamOptions: options,
      formatPending: null,
      formatRejected: !accepted,
    });
    this.optionsAnnounced = this.sendChannel(JSON.stringify(options));
  }

  private refreshChannel() {
    const ready =
      this.peer?.connectionState === "connected" &&
      this.channel?.readyState === "open";
    if (ready && !this.snapshot.channelReady && this.role === "viewer")
      this.lastStreamSync = performance.now();
    this.update({
      channelReady: ready,
      canControl: this.canGrantControl(),
      ...(this.role === "viewer"
        ? {
            control: Boolean(ready && this.viewerGrant),
            clipboardAvailable: Boolean(
              ready && this.viewerGrant && this.clipboardGrant,
            ),
          }
        : {}),
    });
    if (this.role === "host" && ready && !this.displaySwitch) {
      if (this.pendingQuality.length) this.flushQuality();
      else if (!this.qualityAnnounced && !this.qualityTask)
        void this.applyQuality(this.preferredQuality);
      if (this.displayAnnounced !== this.channel)
        this.sendDisplayList(this.displayRejected);
      if (!this.optionsAnnounced)
        this.publishStreamOptions(!this.snapshot.formatRejected);
      if (
        this.resumeAfterDisplay &&
        this.optionsAnnounced &&
        this.displayAnnounced === this.channel
      ) {
        this.resumeAfterDisplay = false;
        void this.allowControl();
      }
    }
    if (
      this.unattendedRequestId &&
      !this.unattendedControlAttempted &&
      this.canGrantControl()
    ) {
      this.unattendedControlAttempted = true;
      void this.allowControl();
    }
  }

  async changeQuality(mode: StreamQualityMode) {
    if (
      !streamQualityMode.safeParse(mode).success ||
      (this.role === "viewer" &&
        !(
          this.snapshot.streamOptions?.bitrates ?? legacyStreamQualityModes
        ).some((item) => item === mode)) ||
      !this.snapshot.channelReady ||
      this.snapshot.qualityPending
    )
      return;
    if (this.role === "host") {
      clearTimeout(this.queuedQuality?.timer);
      this.queuedQuality = undefined;
      await this.applyQuality(mode);
      return;
    }
    if (
      !this.snapshot.qualityMode ||
      !this.sendStreamFrame({ type: "stream-quality-request", mode })
    )
      return;
    this.update({ qualityPending: mode, qualityRejected: false });
    this.qualityTimer = setTimeout(
      () => this.update({ qualityPending: null, qualityRejected: true }),
      5_000,
    );
  }

  async changeFormat(format: StreamFormat) {
    if (
      !this.snapshot.channelReady ||
      this.snapshot.formatPending ||
      !streamFormat.safeParse(format).success
    )
      return;
    const options = this.snapshot.streamOptions;
    if (
      !options?.current ||
      sameStreamFormat(options.current, format) ||
      !options.formats.some((item) => sameStreamFormat(item, format))
    )
      return;
    if (this.role === "host") {
      const display = this.nativeCapture?.selection?.selected;
      if (display) await this.switchDisplay(display, format);
    } else if (
      this.sendChannel(
        JSON.stringify({ type: "stream-format-request", format }),
      )
    ) {
      this.update({ formatPending: format, formatRejected: false });
      this.formatTimer = setTimeout(
        () => this.update({ formatPending: null, formatRejected: true }),
        8_000,
      );
    }
  }

  private applyAdaptiveLimit() {
    const { sender, peer } = this;
    const target = this.adaptation.target;
    if (
      target === this.adaptiveLimit ||
      this.role !== "host" ||
      !sender ||
      peer?.connectionState !== "connected" ||
      (!this.snapshot.channelReady && target !== undefined) ||
      this.appliedQuality !== "auto" ||
      this.preferredQuality !== "auto" ||
      this.adapting ||
      this.qualityTask ||
      this.queuedQuality ||
      this.displaySwitch
    )
      return;
    const task = setStreamQualityCap(
      sender,
      "auto",
      this.nativeCapture?.format,
      target,
    )
      .then(
        () => {
          if (this.adapting === task) {
            this.adaptiveLimit = target;
            this.nativeCapture?.setFrameLimit?.(target?.fps ?? null);
          }
        },
        () => {
          // The browser keeps its previous parameters. Retry on the next poll.
        },
      )
      .finally(() => {
        if (this.adapting === task) this.adapting = undefined;
      });
    this.adapting = task;
  }

  private async applyQuality(mode: StreamQualityMode) {
    const { sender, peer } = this;
    if (
      this.role !== "host" ||
      peer?.connectionState !== "connected" ||
      !this.snapshot.channelReady
    )
      return;
    if (this.qualityTask || this.displaySwitch) {
      this.announceQuality(this.appliedQuality ?? "auto", false);
      return;
    }
    const task = {};
    this.qualityTask = task;
    this.update({ qualityPending: mode, qualityRejected: false });
    let accepted = false;
    try {
      if (this.adapting) await this.adapting;
      if (this.qualityTask !== task || this.peer !== peer) return;
      const format = this.nativeCapture?.format;
      if (
        mode !== this.appliedQuality ||
        this.adaptiveLimit ||
        format?.resolution === "original" ||
        (format?.fps ?? 0) >= 60
      ) {
        if (!sender) throw new Error("No video sender available");
        await setStreamQualityCap(sender, mode, format);
      }
      if (this.qualityTask !== task || this.peer !== peer) return;
      this.adaptation.reset();
      this.adaptiveLimit = undefined;
      this.nativeCapture?.setFrameLimit?.(null);
      this.appliedQuality = mode;
      this.preferredQuality = mode;
      accepted = true;
    } catch {
      // Keep the mode previously applied to this sender if WebRTC rejects the change.
    } finally {
      if (this.qualityTask === task && this.peer === peer) {
        this.qualityTask = undefined;
        const effective = this.appliedQuality ?? "auto";
        this.update({
          qualityMode: effective,
          qualityPending: null,
          qualityRejected: !accepted,
        });
        this.announceQuality(effective, accepted);
      }
    }
  }

  requestControl() {
    if (
      this.role !== "viewer" ||
      this.snapshot.control ||
      this.snapshot.controlRequested ||
      performance.now() - this.controlRequestedAt < 3_000 ||
      !this.sendChannel(inputControlRequest)
    )
      return;
    this.controlRequestedAt = performance.now();
    this.update({ controlRequested: true });
    this.requestTimer = setTimeout(
      () => this.update({ controlRequested: false }),
      15_000,
    );
  }

  declineControlRequest() {
    if (
      this.role !== "host" ||
      !this.snapshot.controlRequested ||
      this.granting
    )
      return;
    clearTimeout(this.requestTimer);
    this.update({ controlRequested: false });
    this.sendChannel("input-disabled");
  }

  private resetStreamState(newPeer = false) {
    if (newPeer) {
      this.encoderMonitor = new EncoderMonitor();
      this.nativeCapture?.setFrameLimit?.(null);
      this.appliedQuality = "auto";
      this.adaptiveLimit = undefined;
      this.adapting = undefined;
    } else if (this.qualityTask) this.appliedQuality = null;
    // If only the data channel closes, the video sender can stay live.
    // Remember its cap until the next poll can actually remove it.
    this.adaptation.reset();
    this.lastStreamSync = -Infinity;
    this.pendingQuality = [];
    this.displayAnnounced = undefined;
    this.displayRejected = false;
    this.resumeAfterDisplay = false;
    this.qualityTask = undefined;
    this.qualityAnnounced = false;
    this.optionsAnnounced = false;
    this.sample = undefined;
    this.hostVideoSample = undefined;
    this.statsPoll = undefined;
    this.statsReceivedAt = -Infinity;
    this.qualityReceivedAt = -Infinity;
    this.controlRequestedAt = -Infinity;
    this.viewerGrant = false;
    this.resetClipboard();
    clearTimeout(this.qualityTimer);
    clearTimeout(this.formatTimer);
    clearTimeout(this.requestTimer);
    clearTimeout(this.queuedQuality?.timer);
    this.queuedQuality = undefined;
    this.update({
      channelReady: false,
      encoder: undefined,
      clipboardAvailable: false,
      extendedInput: false,
      qualityMode: this.role === "host" ? this.appliedQuality : null,
      qualityPending: null,
      qualityRejected: false,
      streamOptions: null,
      formatPending: null,
      formatRejected: false,
      stats: null,
      controlRequested: false,
      control: false,
      canControl: false,
    });
  }

  private attachChannel(channel: RTCDataChannel) {
    this.channel = channel;
    this.resetClipboard();
    this.extendedInput = false;
    this.viewerGrant = false;
    if (this.role === "host") {
      channel.bufferedAmountLowThreshold = 2048;
      channel.onbufferedamountlow = () => {
        if (this.channel === channel && this.hasPendingAnnouncements()) {
          this.refreshChannel();
        }
      };
    }
    channel.onopen = () => {
      if (this.channel === channel) this.refreshChannel();
    };
    channel.onclose = () => {
      if (this.channel !== channel) return;
      this.extendedInput = false;
      this.stopControl();
      this.resetStreamState();
    };
    channel.onmessage = (event) => {
      if (this.channel !== channel || typeof event.data !== "string") return;
      if (event.data.startsWith(clipboardPrefix)) {
        if (this.peer?.connectionState === "connected" && this.clipboardGrant) {
          if (this.role === "host") this.receiveClipboard(event.data);
          else if (this.snapshot.control)
            this.clipboard.receive(event.data, this.clipboardGrant);
        }
        return;
      }
      if (event.data.length > maxDisplayMessageLength) return;
      if (this.role === "viewer") {
        if (event.data === "input-enabled" || event.data === "input-disabled") {
          this.resetClipboard();
          this.extendedInput = false;
          this.viewerGrant = event.data === "input-enabled";
          clearTimeout(this.requestTimer);
          this.update({
            control: this.snapshot.channelReady && this.viewerGrant,
            clipboardAvailable: false,
            extendedInput: false,
            controlRequested: false,
          });
          return;
        }
        if (event.data === extendedInputCapabilities && this.viewerGrant) {
          this.extendedInput = true;
          this.update({ extendedInput: true });
          return;
        }
        if (event.data.startsWith(clipboardCapability) && this.viewerGrant) {
          const grant = event.data.slice(clipboardCapability.length);
          if (!this.clipboardGrant && /^[0-9a-f]{32}$/.test(grant)) {
            this.clipboardGrant = grant;
            this.update({ clipboardAvailable: this.snapshot.control });
            this.media.authorize(grant);
          }
          return;
        }
        if (
          event.data === "audio-capability-v1" &&
          this.viewerGrant &&
          this.clipboardGrant
        ) {
          this.media.handle(event.data);
          return;
        }
      }
      if (this.peer?.connectionState !== "connected") return;
      if (this.snapshot.control && this.media.handle(event.data)) return;
      if (this.role === "host" && event.data === STREAM_SYNC) {
        const now = performance.now();
        if (
          this.displaySwitch ||
          this.qualityTask ||
          now - this.lastStreamSync < 2_000
        )
          return;
        this.lastStreamSync = now;
        // A viewer can reconnect after our first announcements went out.
        // Only repeat metadata, never a control grant or clipboard capability.
        this.announceQuality(
          this.appliedQuality ?? "auto",
          !this.snapshot.qualityRejected,
        );
        this.publishStreamOptions(!this.snapshot.formatRejected);
        this.sendDisplayList();
        return;
      }
      if (this.role === "host" && event.data === inputControlRequest) {
        const now = performance.now();
        if (
          !this.snapshot.control &&
          !this.snapshot.controlRequested &&
          now - this.controlRequestedAt >= 3_000
        ) {
          this.controlRequestedAt = now;
          this.update({ controlRequested: true });
          this.requestTimer = setTimeout(
            () => this.declineControlRequest(),
            60_000,
          );
        }
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(event.data);
      } catch {
        return;
      }
      const displayFrame = displayControlMessage.safeParse(raw);
      if (displayFrame.success) {
        if (displayFrame.data.type === "display-select" && this.role === "host")
          void this.switchDisplay(displayFrame.data.id);
        return;
      }
      if (event.data.length <= 1024) {
        const formatFrame = streamFormatFrame.safeParse(raw);
        if (formatFrame.success) {
          const frame = formatFrame.data;
          if (this.role === "viewer" && frame.type === "stream-options") {
            clearTimeout(this.formatTimer);
            this.update({
              streamOptions: frame,
              formatPending: null,
              formatRejected: !frame.accepted,
            });
          } else if (
            this.role === "host" &&
            frame.type === "stream-format-request"
          ) {
            const selection = this.nativeCapture?.selection;
            if (
              selection &&
              this.snapshot.streamOptions?.formats.some((item) =>
                sameStreamFormat(item, frame.format),
              )
            ) {
              if (
                this.nativeCapture?.format &&
                sameStreamFormat(this.nativeCapture.format, frame.format)
              )
                this.publishStreamOptions();
              else void this.switchDisplay(selection.selected, frame.format);
            } else if (!this.displaySwitch) this.publishStreamOptions(false);
          }
          return;
        }
      }
      if (event.data.length > 256) return;
      const cursorFrame = cursorModeFrame.safeParse(raw);
      if (cursorFrame.success) {
        if (this.role === "host") {
          const capture = this.nativeCapture;
          const local =
            cursorFrame.data.mode === "local" &&
            this.lease &&
            capture?.setCursorInVideo;
          if (!local) capture?.setCursorInVideo?.(true);
          const acknowledged = this.sendChannel(
            JSON.stringify({
              type: "cursor-mode",
              mode: local ? "local" : "video",
            }),
          );
          if (local && acknowledged) capture?.setCursorInVideo?.(false);
        }
        return;
      }
      const streamFrame = streamControlMessage.safeParse(raw);
      if (streamFrame.success) this.receiveStreamFrame(streamFrame.data);
      else if (this.role === "host") this.receiveInput(raw);
    };
    this.refreshChannel();
  }

  private receiveStreamFrame(frame: StreamControlMessage) {
    if (this.role === "viewer") {
      if (frame.type !== "stream-quality") return;
      clearTimeout(this.qualityTimer);
      this.update({
        qualityMode: frame.mode,
        qualityPending: null,
        qualityRejected: !frame.accepted,
      });
      return;
    }
    const now = performance.now();
    if (frame.type === "stream-quality-request") {
      const delay = 1_000 - (now - this.qualityReceivedAt);
      if (this.queuedQuality) {
        this.queuedQuality.mode = frame.mode;
      } else if (delay > 0) {
        this.queuedQuality = {
          mode: frame.mode,
          timer: setTimeout(() => {
            const mode = this.queuedQuality?.mode;
            this.queuedQuality = undefined;
            if (!mode) return;
            this.qualityReceivedAt = performance.now();
            void this.applyQuality(mode);
          }, delay),
        };
      } else {
        this.qualityReceivedAt = now;
        void this.applyQuality(frame.mode);
      }
    } else if (
      frame.type === "stream-stats" &&
      now - this.statsReceivedAt >= 800
    ) {
      this.statsReceivedAt = now;
      const { rttMs, bitrateKbps, lossPermille, jitterMs, fps } = frame;
      const stats = { rttMs, bitrateKbps, lossPermille, jitterMs, fps };
      this.update({ stats });
      if (
        this.appliedQuality === "auto" &&
        !this.qualityTask &&
        !this.displaySwitch
      ) {
        this.adaptation.observe(stats, now);
        this.applyAdaptiveLimit();
      }
    }
  }

  private canGrantControl() {
    const track = this.capture?.getVideoTracks()[0];
    return (
      this.role === "host" &&
      isTauri() &&
      /Windows/i.test(navigator.userAgent) &&
      track?.readyState === "live" &&
      !track.muted &&
      !this.displaySwitch &&
      !this.resumeAfterDisplay &&
      (this.lease != null ||
        !this.nativeCapture?.selection ||
        this.displayAnnounced === this.channel) &&
      (this.nativeCapture != null ||
        track.getSettings().displaySurface === "monitor") &&
      this.peer?.connectionState === "connected" &&
      this.channel?.readyState === "open"
    );
  }

  async allowControl() {
    if (this.lease || this.granting || !this.canGrantControl()) return;
    const grant = this.grantControl(this.channel);
    this.granting = grant;
    try {
      await grant;
    } finally {
      if (this.granting === grant) this.granting = undefined;
    }
  }

  private async grantControl(channel: RTCDataChannel | undefined) {
    try {
      const token = await invoke<string>(
        "begin_remote_assistance_input",
        this.unattendedRequestId
          ? { requestId: this.unattendedRequestId }
          : undefined,
      );
      if (this.stopped || !this.canGrantControl() || this.channel !== channel) {
        await invoke("end_remote_assistance_input", { token }).catch(() => {});
        return;
      }
      this.lease = token;
      channel?.send("input-enabled");
      channel?.send(extendedInputCapabilities);
      // This per-grant nonce is independent of the private native lease.
      this.clipboardGrant = crypto.randomUUID().replaceAll("-", "");
      channel?.send(clipboardCapability + this.clipboardGrant);
      this.media.authorize(this.clipboardGrant, token);
      clearTimeout(this.requestTimer);
      this.update({ control: true, controlRequested: false, error: null });
      void this.checkLease(token);
    } catch {
      void this.stopControl();
      if (this.displaySwitch || this.stopped || this.channel !== channel)
        return;
      if (this.unattendedRequestId) this.end("controlUnavailable");
      else this.update({ error: "controlUnavailable" });
    }
  }

  private async checkLease(token: string) {
    if (this.lease !== token) return;
    const active =
      this.canGrantControl() &&
      (await invoke<boolean>("remote_assistance_input_status", { token }).catch(
        () => false,
      ));
    if (this.lease !== token) return;
    if (!active) {
      if (this.unattendedRequestId) this.end();
      else this.stopControl();
      return;
    }
    this.leaseTimer = setTimeout(() => void this.checkLease(token), 350);
  }

  stopControl() {
    const token = this.lease;
    this.inputQueue = [];
    this.resetClipboard();
    this.nativeCapture?.setCursorInVideo?.(true);
    if (!token) return this.releasingControl;
    this.lease = undefined;
    clearTimeout(this.leaseTimer);
    const release = invoke<void>("end_remote_assistance_input", {
      token,
    }).catch(() => {});
    this.releasingControl = release;
    void release.then(() => {
      if (this.releasingControl === release) this.releasingControl = undefined;
    });
    if (this.channel?.readyState === "open") {
      try {
        this.channel.send("input-disabled");
      } catch {
        /* the channel is closing */
      }
    }
    this.update({ control: false, canControl: this.canGrantControl() });
    return release;
  }

  private resetClipboard() {
    this.media.revoke();
    this.clipboard.cancel();
    this.clipboardGrant = undefined;
    this.lastClipboardId = 0;
  }

  setSystemAudio(enabled: boolean) {
    if (this.snapshot.control && this.snapshot.channelReady)
      this.media.setAudio(enabled);
  }

  get transferOwner(): object | undefined {
    return this.media.transfer;
  }

  transfer(kind: TransferKind, send: boolean, file?: File) {
    if (
      this.role === "viewer" &&
      this.snapshot.control &&
      this.snapshot.channelReady
    )
      this.media.transfer?.start(kind, send, file);
  }

  cancelTransfer() {
    this.media.transfer?.cancel();
  }

  async requestClipboard(
    action: ClipboardAction,
    text?: string,
  ): Promise<string | null> {
    if (
      this.role !== "viewer" ||
      !this.snapshot.control ||
      !this.snapshot.clipboardAvailable ||
      !this.clipboardGrant
    )
      throw new Error("denied");
    return this.clipboard.request(
      this.clipboardGrant,
      (frame) => this.sendChannel(frame),
      action,
      text,
    );
  }

  private receiveClipboard(message: string) {
    const grant = this.clipboardGrant;
    if (!grant || !this.lease || !this.canGrantControl()) return;
    const request = readClipboardRequest(message, grant);
    if (!request || request.id <= this.lastClipboardId) return;
    this.lastClipboardId = request.id;
    // Serialize with pointer/key events, in particular clicks that change focus.
    if (this.inputQueue.length >= 12) {
      this.sendChannel(clipboardFrame(grant, request.id, "unavailable"));
      return;
    }
    this.inputQueue.push({ input: request, received: performance.now() });
    void this.drainInput();
  }

  private async handleClipboard(
    token: string,
    request: ClipboardRequest,
    stale: boolean,
  ) {
    const grant = this.clipboardGrant;
    if (!grant) return;
    const { id, action, text } = request;
    let reply: string;
    try {
      if (stale) throw "unavailable";
      const result = await invoke<string | null>(
        "remote_assistance_clipboard",
        { token, action, text },
      );
      const value =
        action === "read" || action === "copyRead" ? (result ?? "") : undefined;
      const error = value === undefined ? null : clipboardTextError(value);
      reply = error
        ? clipboardFrame(grant, id, error)
        : clipboardFrame(grant, id, "ok", value);
    } catch (error) {
      reply = clipboardFrame(grant, id, clipboardError(error));
    }
    if (
      token === this.lease &&
      grant === this.clipboardGrant &&
      this.canGrantControl()
    )
      this.sendChannel(reply);
  }

  private receiveInput(raw: unknown) {
    if (!this.lease || !this.canGrantControl()) return;
    const input = remoteInput.safeParse(raw);
    if (!input.success) return;
    const next = { input: input.data, received: performance.now() };
    const tail = this.inputQueue.at(-1);
    if (input.data.type === "move" && tail?.input.type === "move") {
      // A queued position can be replaced as long as no click or key separates it.
      this.inputQueue[this.inputQueue.length - 1] = next;
    } else if (this.inputQueue.length < 12) {
      this.inputQueue.push(next);
    } else return;
    void this.drainInput();
  }

  private async drainInput() {
    if (this.sendingInput) return;
    this.sendingInput = true;
    try {
      while (this.lease && this.canGrantControl() && this.inputQueue.length) {
        const token = this.lease;
        const next = this.inputQueue.shift();
        if (!next) continue;
        const stale = performance.now() - next.received > 250;
        if (next.input.type === "clipboard") {
          await this.handleClipboard(token, next.input, stale);
          continue;
        }
        if (stale) continue;
        await invoke("send_remote_assistance_input", {
          token,
          input: next.input,
        }).catch(() => {
          if (this.lease === token) this.stopControl();
        });
      }
    } finally {
      this.sendingInput = false;
    }
  }

  sendInput(input: RemoteInput) {
    if (
      this.role !== "viewer" ||
      !this.snapshot.control ||
      (!this.extendedInput &&
        (input.type === "drag" || input.type === "text")) ||
      this.peer?.connectionState !== "connected" ||
      this.channel?.readyState !== "open" ||
      this.channel.bufferedAmount > 2048
    )
      return;
    const now = performance.now();
    if (input.type === "move" && now - this.lastMove < POINTER_INTERVAL_MS)
      return;
    const validated = remoteInput.safeParse(input);
    if (!validated.success) return;
    if (validated.data.type === "move") this.lastMove = now;
    this.channel.send(JSON.stringify(validated.data));
  }

  private closePeer() {
    this.stopControl();
    this.media.close();
    clearInterval(this.polling);
    clearTimeout(this.negotiating);
    const { peer, channel } = this;
    this.peer = undefined;
    this.channel = undefined;
    this.sender = undefined;
    this.resetStreamState(true);
    channel?.close();
    peer?.close();
    this.descriptionSent = false;
    this.pendingCandidates = [];
  }

  end(error: string | null = null) {
    if (this.stopped) return;
    this.stopped = true;
    this.displaySwitch = undefined;
    clearTimeout(this.expired);
    this.closePeer();
    void this.nativeCapture?.stop();
    this.nativeCapture = undefined;
    this.capture?.getTracks().forEach((track) => track.stop());
    this.capture = undefined;
    this.socket?.close();
    this.socket = undefined;
    this.cipher = undefined;
    this.iceServers = [];
    this.turnTiers = undefined;
    this.update({
      phase: "ended",
      stream: null,
      path: null,
      control: false,
      canControl: false,
      error,
    });
  }
}

import { webcrypto } from "node:crypto";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  displayControlMessage,
  inviteKeys,
  maxDisplayMessageLength,
  newInvite,
  normalizeSignalUrl,
  remoteInput,
  signalCrypto,
  streamControlMessage,
  streamFormatFrame,
  type StreamFormat,
} from "@/features/remote-assistance/protocol";
import {
  orderVideoCodecs,
  RemoteAssistanceSession,
  selectedPath,
  setStreamQualityCap,
  tuneVideoBitrateSdp,
} from "@/features/remote-assistance/session";
import { captureWindowsDesktop } from "@/features/remote-assistance/desktopCapture";
import {
  readHostVideoStats,
  readStreamStats,
} from "@/features/remote-assistance/streamStats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("@/features/remote-assistance/desktopCapture", () => ({
  availableWindowsCaptureFormats: () => [{ resolution: "720p", fps: 20 }],
  captureWindowsDesktop: vi.fn(),
  defaultWindowsCaptureFormat: { resolution: "720p", fps: 20 },
}));

describe("desktop assistance protocol", () => {
  beforeEach(() => vi.stubGlobal("crypto", webcrypto));
  afterEach(() => vi.unstubAllGlobals());

  it("authenticates the invitation, peer role and signal order", async () => {
    const invite = newInvite();
    const independentlyDerived = await inviteKeys(invite);
    const keys = await inviteKeys(invite);
    expect(keys.room).toBe(independentlyDerived.room);
    const host = signalCrypto(keys, "host");
    const viewer = signalCrypto(independentlyDerived, "viewer");
    const otherKeys = await inviteKeys(newInvite());
    expect(otherKeys.room).not.toBe(keys.room);
    const stranger = signalCrypto(otherKeys, "host");
    const hello = await viewer.seal({ type: "hello" });
    const retry = await viewer.seal({ type: "retry", epoch: 0 });
    await expect(stranger.open(hello)).rejects.toThrow();
    await expect(viewer.open(hello)).rejects.toThrow();
    await expect(host.open(retry)).rejects.toThrow();
    const changed = hello.data.startsWith("A") ? "B" : "A";
    await expect(
      host.open({ ...hello, data: changed + hello.data.slice(1) }),
    ).rejects.toThrow();
    await expect(host.open(hello)).resolves.toEqual({ type: "hello" });
    await expect(host.open(hello)).rejects.toThrow();
    await expect(host.open(retry)).resolves.toEqual({
      type: "retry",
      epoch: 0,
    });
  });

  it.each(["account", "invite", "wrong key"] as const)(
    "automatically captures the desktop only after a verified account hello (%s)",
    async (mode) => {
      vi.mocked(isTauri).mockReturnValue(true);
      const capture = vi.mocked(captureWindowsDesktop);
      capture.mockClear().mockImplementation(() => new Promise(() => {}));
      const socket = {
        close: vi.fn(),
        onmessage: undefined as
          | ((message: { data: string }) => void)
          | undefined,
      };
      vi.stubGlobal("WebSocket", function () {
        return socket;
      });
      const invite = newInvite();
      const keys = await inviteKeys(invite);
      const update = vi.fn();
      const host = new RemoteAssistanceSession("host", { update });
      const connect = { invite, server: "wss://example.test/signal" };
      try {
        await host.connect(
          mode === "invite"
            ? connect
            : {
                ...connect,
                room: keys.room,
                ticket: "test-role-ticket",
                unattendedRequestId: "request-1",
              },
        );
        const receive = (frame: object) =>
          socket.onmessage?.({ data: JSON.stringify(frame) });
        receive({ type: "joined", ttlMs: 60_000, iceServers: [] });
        receive({ type: "peer-ready", ttlMs: 60_000 });
        await vi.waitFor(() =>
          expect(update).toHaveBeenLastCalledWith(
            expect.objectContaining({ phase: "waiting" }),
          ),
        );
        expect(capture).not.toHaveBeenCalled();
        const viewerKeys =
          mode === "wrong key" ? await inviteKeys(newInvite()) : keys;
        receive(
          await signalCrypto(viewerKeys, "viewer").seal({ type: "hello" }),
        );
        await vi.waitFor(() =>
          expect(update).toHaveBeenLastCalledWith(
            expect.objectContaining({
              phase: mode === "wrong key" ? "ended" : "approval",
            }),
          ),
        );
        if (mode === "account")
          expect(capture).toHaveBeenCalledWith(
            "request-1",
            expect.any(Function),
          );
        else expect(capture).not.toHaveBeenCalled();
      } finally {
        host.end();
      }
    },
  );

  it("keeps unencrypted signaling local and limits remote input values", () => {
    expect(normalizeSignalUrl("https://assist.example.com")).toBe(
      "wss://assist.example.com/signal",
    );
    expect(normalizeSignalUrl("ws://127.0.0.1:18790")).toBe(
      "ws://127.0.0.1:18790/signal",
    );
    expect(() => normalizeSignalUrl("ws://example.com")).toThrow();
    expect(() =>
      normalizeSignalUrl("wss://secret@example.com/signal"),
    ).toThrow();
    expect(remoteInput.safeParse({ type: "move", x: 0, y: 1 }).success).toBe(
      true,
    );
    expect(remoteInput.safeParse({ type: "move", x: 1.01, y: 1 }).success).toBe(
      false,
    );
    expect(
      remoteInput.safeParse({ type: "key", code: "F11", shift: true }).success,
    ).toBe(false);
  });

  it("bounds drag geometry and accepts only short, well-formed keyboard text", () => {
    const drag = { type: "drag", x: 0.25, y: 0.75, toX: 0.75, toY: 0.25 };
    expect(remoteInput.parse(drag)).toEqual(drag);
    for (const invalid of [
      { ...drag, toX: -0.01 },
      { ...drag, toY: Infinity },
      { ...drag, button: "right" },
    ]) {
      expect(remoteInput.safeParse(invalid).success).toBe(false);
    }

    for (const text of ["中文输入 🙂", " ", "🖥".repeat(32)]) {
      expect(remoteInput.safeParse({ type: "text", text }).success).toBe(true);
    }
    for (const text of [
      "",
      "🖥".repeat(33),
      "a\nb",
      "\u0085",
      "\u2029",
      "\ud800",
    ]) {
      expect(remoteInput.safeParse({ type: "text", text }).success).toBe(false);
    }
  });

  it("accepts physical monitor geometry and requires a unique, selected display", () => {
    const first = { id: "1", width: 3840, height: 2160 };
    const second = { id: "2", width: 2560, height: 1440 };
    const all = { id: "all", width: 6400, height: 2160 };
    const list = {
      type: "display-list",
      displays: [first, second, all],
      selected: "1",
    };
    expect(displayControlMessage.parse(list)).toEqual(list);
    expect(displayControlMessage.parse({ ...list, failed: true })).toEqual({
      ...list,
      failed: true,
    });
    expect(
      displayControlMessage.parse({ type: "display-select", id: "all" }),
    ).toEqual({ type: "display-select", id: "all" });
    for (const invalid of [
      { ...list, selected: "3" },
      { ...list, displays: [first, first] },
      { ...list, displays: [{ ...first, width: 65_537 }] },
      { ...list, failed: false },
      { type: "display-select", id: "33" },
      { type: "display-select", id: "all", x: 0 },
    ])
      expect(displayControlMessage.safeParse(invalid).success).toBe(false);
  });

  it("fits 32 maximum-size monitors and the combined option in one frame", () => {
    const dimensions = { width: 65_536, height: 65_536 };
    const displays = Array.from({ length: 32 }, (_, index) => ({
      id: String(index + 1),
      ...dimensions,
    }));
    const list = {
      type: "display-list",
      displays: [...displays, { id: "all", ...dimensions }],
      selected: "32",
      failed: true,
    };
    expect(displayControlMessage.parse(list)).toEqual(list);
    expect(
      new TextEncoder().encode(JSON.stringify(list)).byteLength,
    ).toBeLessThanOrEqual(maxDisplayMessageLength);
  });

  it("keeps the newest queued pointer position without reordering clicks", async () => {
    const host = new RemoteAssistanceSession("host", { update: vi.fn() });
    Object.assign(host, { lease: "test-lease", canGrantControl: () => true });
    const input = host as unknown as { receiveInput(event: unknown): void };
    const initial = { type: "move", x: 0, y: 0 };
    const beforeClick = { type: "move", x: 0.2, y: 0.2 };
    const click = { type: "click", button: "left", x: 0.2, y: 0.2 };
    const afterClick = { type: "move", x: 0.4, y: 0.4 };
    let complete!: () => void;
    const busy = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const native = vi.mocked(invoke);
    native.mockReset();
    native.mockImplementationOnce(() => busy as never);
    native.mockResolvedValue(undefined);
    const calls = () =>
      native.mock.calls
        .filter(([name]) => name === "send_remote_assistance_input")
        .map(([, args]) => args);

    try {
      input.receiveInput(initial);
      input.receiveInput({ type: "move", x: 0.1, y: 0.1 });
      input.receiveInput(beforeClick);
      input.receiveInput(click);
      input.receiveInput({ type: "move", x: 0.3, y: 0.3 });
      input.receiveInput(afterClick);
      expect(calls()).toEqual([{ token: "test-lease", input: initial }]);
      complete();
      await vi.waitFor(() =>
        expect(calls()).toEqual(
          [initial, beforeClick, click, afterClick].map((event) => ({
            token: "test-lease",
            input: event,
          })),
        ),
      );
    } finally {
      complete();
      await host.stopControl();
      native.mockReset();
    }
  });

  it.each(["display", "format", "congested display"] as const)(
    "waits for input release and rolls back a failed %s switch before granting input again",
    async (kind) => {
      const actions: string[] = [];
      const previousTrack = {
        readyState: "live",
        muted: false,
        stop: vi.fn(),
        addEventListener: vi.fn(),
      };
      const restoredTrack = { ...previousTrack };
      const selection = {
        selected: "1",
        displays: [
          { id: "1", width: 3840, height: 2160 },
          { id: "2", width: 2560, height: 1440 },
        ],
      };
      const trackStream = (track: typeof previousTrack) =>
        ({
          getVideoTracks: () => [track],
          getTracks: () => [track],
        }) as unknown as MediaStream;
      const captureProfile = {
        width: 1280,
        height: 720,
        format: { resolution: "720p", fps: 20 } as const,
      };
      const previous = {
        ...captureProfile,
        stream: trackStream(previousTrack),
        selection,
        stop: vi.fn(async () => {
          actions.push("stop capture");
        }),
      };
      const restored = {
        ...captureProfile,
        stream: trackStream(restoredTrack),
        selection,
        stop: vi.fn(async () => {}),
      };
      const channel = {
        readyState: "open",
        bufferedAmount: 0,
        close: vi.fn(),
        send: vi.fn((message: string) => actions.push(message)),
      };
      const replaceTrack = vi.fn(async () => {
        actions.push("replace");
        if (kind === "congested display") channel.bufferedAmount = 2049;
      });
      const sender = { replaceTrack };
      let release!: () => void;
      const releaseInput = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ua = vi
        .spyOn(navigator, "userAgent", "get")
        .mockReturnValue("Windows");
      vi.mocked(isTauri).mockReturnValue(true);
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (
          command === "end_remote_assistance_input" &&
          args &&
          "token" in args &&
          args.token === "old-token"
        ) {
          actions.push("release input");
          return releaseInput as never;
        }
        if (command === "begin_remote_assistance_input") {
          actions.push("grant input");
          return "restored-token" as never;
        }
        if (command === "remote_assistance_input_status") return true as never;
        return undefined as never;
      });
      vi.mocked(captureWindowsDesktop).mockImplementation(
        async (_id, _failure, display, format) => {
          actions.push(`begin ${display} at ${format?.fps ?? 20}`);
          if (display === "2" || format?.fps === 60)
            throw new Error("unavailable capture frame");
          return restored;
        },
      );
      const host = new RemoteAssistanceSession("host", { update: vi.fn() });
      Object.assign(host, {
        unattendedRequestId: "verified-request",
        unattendedControlAttempted: true,
        nativeCapture: previous,
        capture: previous.stream,
        peer: { connectionState: "connected", close: vi.fn() },
        channel,
        displayAnnounced: channel,
        sender,
        lease: "old-token",
        qualityAnnounced: true,
      });
      try {
        const change = (
          host as unknown as {
            switchDisplay(id: string, format?: StreamFormat): Promise<void>;
          }
        ).switchDisplay(
          kind === "format" ? "1" : "2",
          kind === "format" ? { resolution: "720p", fps: 60 } : undefined,
        );
        expect(actions).toEqual(["release input", "input-disabled"]);
        expect(previous.stop).not.toHaveBeenCalled();
        release();
        await change;
        expect(replaceTrack).toHaveBeenCalledWith(restoredTrack);
        if (kind === "congested display") {
          expect(channel.close).not.toHaveBeenCalled();
          expect(actions).not.toContain("grant input");
          channel.bufferedAmount = 0;
          const internals = host as unknown as {
            refreshChannel(): void;
            granting?: Promise<void>;
          };
          internals.refreshChannel();
          await internals.granting;
        }
        expect(actions).toEqual([
          "release input",
          "input-disabled",
          "stop capture",
          kind === "format" ? "begin 1 at 60" : "begin 2 at 20",
          "begin 1 at 20",
          "replace",
          ...(kind !== "format"
            ? [
                JSON.stringify({
                  type: "display-list",
                  ...selection,
                  failed: true,
                }),
              ]
            : []),
          expect.stringContaining(`"accepted":${kind !== "format"}`),
          "grant input",
          "input-enabled",
          "input-capabilities:drag,text",
          expect.stringMatching(
            /^input-capabilities:clipboard-v1:[0-9a-f]{32}$/,
          ),
        ]);
      } finally {
        host.end();
        ua.mockRestore();
      }
    },
  );

  it("reports the selected ICE pair, including relays used only by the peer", async () => {
    const stats = new Map<string, object>([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { candidateType: "srflx" }],
    ]);
    const peer = {
      getStats: async () => stats,
    } as unknown as RTCPeerConnection;
    await expect(selectedPath(peer)).resolves.toBeNull();
    stats.set("remote", { candidateType: "relay" });
    await expect(selectedPath(peer)).resolves.toBe("relay");
    stats.set("remote", { candidateType: "prflx" });
    await expect(selectedPath(peer)).resolves.toBe("direct");
  });

  it("validates the negotiated stream controls and bounded metric integers", () => {
    const report = {
      type: "stream-stats",
      rttMs: 37,
      bitrateKbps: 1284,
      lossPermille: 4,
      jitterMs: null,
      fps: 24,
    };
    expect(streamControlMessage.parse(report)).toEqual(report);
    expect(
      streamControlMessage.safeParse({ ...report, rttMs: 2.5 }).success,
    ).toBe(false);
    expect(
      streamControlMessage.safeParse({ ...report, lossPermille: 1001 }).success,
    ).toBe(false);
    expect(
      streamControlMessage.safeParse({ ...report, fps: 241 }).success,
    ).toBe(false);
    expect(
      streamControlMessage.safeParse({
        type: "stream-quality-request",
        mode: "4m",
        control: true,
      }).success,
    ).toBe(false);
    expect(
      streamControlMessage.safeParse({
        type: "stream-quality-request",
        mode: "unlimited",
      }).success,
    ).toBe(false);
    expect(
      streamControlMessage.parse({
        type: "stream-quality",
        mode: "2m",
        accepted: false,
      }),
    ).toMatchObject({ mode: "2m" });
  });

  it("uses receiver deltas and the selected connection instead of treating the cap as throughput", () => {
    const report = (
      timestamp: number,
      bytesReceived: number,
      packetsReceived: number,
      packetsLost: number,
      framesDecoded: number,
      id = "video",
    ) =>
      new Map<string, object>([
        ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
        [
          "pair",
          {
            currentRoundTripTime: 0.041,
            localCandidateId: "local",
            remoteCandidateId: "remote",
          },
        ],
        ["local", { candidateType: "host" }],
        ["remote", { candidateType: "relay" }],
        ["codec", { mimeType: "video/VP8" }],
        ["repair", { mimeType: "video/rtx" }],
        [
          "repair-inbound",
          {
            type: "inbound-rtp",
            id: "repair-inbound",
            kind: "video",
            codecId: "repair",
            timestamp,
            bytesReceived: 2_200_000,
          },
        ],
        [
          "video",
          {
            type: "inbound-rtp",
            kind: "video",
            transportId: "transport",
            codecId: "codec",
            id,
            timestamp,
            bytesReceived,
            packetsReceived,
            packetsLost,
            framesDecoded,
            jitter: 0.003,
          },
        ],
      ]) as unknown as RTCStatsReport;
    const first = readStreamStats(report(1_000, 100_000, 100, 4, 24));
    expect(first.stats).toEqual({
      rttMs: 41,
      bitrateKbps: null,
      lossPermille: null,
      jitterMs: 3,
      fps: null,
    });
    const second = readStreamStats(
      report(3_000, 1_100_000, 298, 6, 72),
      first.sample,
    );
    expect(second.path).toBe("relay");
    expect(second.stats).toEqual({
      rttMs: 41,
      bitrateKbps: 4000,
      lossPermille: 10,
      jitterMs: 3,
      fps: 24,
    });
    expect(
      readStreamStats(
        report(4_000, 1_200_000, 320, 6, 96, "new-video"),
        second.sample,
      ).stats.bitrateKbps,
    ).toBeNull();
  });

  it("accepts only advertised capture profiles and bounded raster sizes", () => {
    const format = { resolution: "original", fps: 60 };
    const options = {
      type: "stream-options",
      bitrates: ["auto", "1m", "30m"],
      formats: [format, { resolution: "720p", fps: 144 }],
      current: { ...format, width: 2560, height: 1440 },
      accepted: true,
    };
    expect(streamFormatFrame.parse(options)).toEqual(options);
    expect(
      streamFormatFrame.parse({ type: "stream-format-request", format }),
    ).toEqual({ type: "stream-format-request", format });
    for (const invalid of [
      { bitrates: ["1m", "1m"] },
      { formats: [format, format] },
      { current: { ...options.current, fps: 144 } },
      { current: { ...options.current, width: 0 } },
      { current: null },
    ]) {
      expect(
        streamFormatFrame.safeParse({ ...options, ...invalid }).success,
      ).toBe(false);
    }
  });

  it("sends the latest capture options after the control channel drains", () => {
    const host = new RemoteAssistanceSession("host", { update: vi.fn() });
    const channel = {
      readyState: "open",
      bufferedAmount: 2049,
      onbufferedamountlow: undefined as (() => void) | undefined,
      close: vi.fn(),
      send: vi.fn(),
    };
    Object.assign(host, {
      peer: { connectionState: "connected", close: vi.fn() },
      qualityAnnounced: true,
    });
    try {
      (
        host as unknown as { attachChannel(value: RTCDataChannel): void }
      ).attachChannel(channel as unknown as RTCDataChannel);
      expect(channel.send).not.toHaveBeenCalled();

      channel.bufferedAmount = 0;
      channel.onbufferedamountlow?.();
      const [frame] = channel.send.mock.calls[0];
      expect(streamFormatFrame.parse(JSON.parse(frame))).toMatchObject({
        type: "stream-options",
        bitrates: expect.arrayContaining(["1m", "30m"]),
        current: null,
      });
      channel.onbufferedamountlow?.();
      expect(channel.send).toHaveBeenCalledTimes(1);
    } finally {
      host.end();
    }
  });

  it("only removes the baked cursor for a granted viewer and restores it on release", async () => {
    const host = new RemoteAssistanceSession("host", { update: vi.fn() });
    const setCursorInVideo = vi.fn();
    const channel = {
      readyState: "open",
      bufferedAmount: 0,
      onmessage: undefined as ((event: { data: string }) => void) | undefined,
      close: vi.fn(),
      send: vi.fn(),
    };
    Object.assign(host, {
      nativeCapture: { setCursorInVideo, stop: async () => {} },
      peer: { connectionState: "connected", close: vi.fn() },
      qualityAnnounced: true,
      optionsAnnounced: true,
    });
    const localRequest = { type: "cursor-mode", mode: "local" };
    const receive = () =>
      channel.onmessage?.({ data: JSON.stringify(localRequest) });
    try {
      (
        host as unknown as { attachChannel(value: RTCDataChannel): void }
      ).attachChannel(channel as unknown as RTCDataChannel);
      receive();
      expect(setCursorInVideo).toHaveBeenLastCalledWith(true);
      expect(channel.send).toHaveBeenLastCalledWith(
        JSON.stringify({ ...localRequest, mode: "video" }),
      );
      Object.assign(host, { lease: "active-lease" });
      receive();
      expect(setCursorInVideo).toHaveBeenLastCalledWith(false);
      expect(channel.send).toHaveBeenLastCalledWith(
        JSON.stringify(localRequest),
      );
      vi.mocked(invoke).mockResolvedValueOnce(undefined);
      await host.stopControl();
      expect(setCursorInVideo).toHaveBeenLastCalledWith(true);
    } finally {
      host.end();
    }
  });

  it("applies a total sender ceiling, removes it on auto and refuses absent encodings", async () => {
    const parameters = {
      encodings: [{ maxBitrate: 500_000 }, { maxBitrate: 500_000 }],
      degradationPreference: undefined as RTCDegradationPreference | undefined,
    };
    const setParameters = vi.fn(async () => undefined);
    const sender = {
      getParameters: () => parameters,
      setParameters,
    } as unknown as RTCRtpSender;
    await setStreamQualityCap(sender, "1m", {
      resolution: "original",
      fps: 30,
    });
    expect(parameters.encodings).toEqual([
      { maxBitrate: 500_000 },
      { maxBitrate: 500_000 },
    ]);
    expect(parameters.degradationPreference).toBe("maintain-resolution");
    await setStreamQualityCap(sender, "auto", { resolution: "720p", fps: 20 });
    expect(parameters.encodings).toEqual([{}, {}]);
    expect(parameters.degradationPreference).toBe("balanced");
    await setStreamQualityCap(sender, "auto", { resolution: "720p", fps: 60 });
    expect(parameters.degradationPreference).toBe("maintain-framerate");
    expect(setParameters).toHaveBeenCalledTimes(3);
    parameters.encodings.length = 0;
    await expect(setStreamQualityCap(sender, "8m")).rejects.toThrow();
  });

  it("reports separate host capture and encoding frame rates for a continuing sender", () => {
    const report = (timestamp: number, framesEncoded: number) =>
      new Map([
        [
          "video-sender",
          {
            id: "video-sender",
            type: "outbound-rtp",
            kind: "video",
            timestamp,
            framesEncoded,
            qualityLimitationReason: "bandwidth",
          },
        ],
      ]) as unknown as RTCStatsReport;
    const initial = readHostVideoStats(report(1_000, 10), 30);
    expect(initial).toMatchObject({ captureFps: null, encodeFps: null });
    const measured = readHostVideoStats(
      report(3_000, 50),
      126,
      initial?.sample,
    );
    expect(measured).toMatchObject({
      captureFps: 48,
      encodeFps: 20,
      limit: "bandwidth",
    });
  });

  it("prefers hardware-friendly H.264 codecs and tunes SDP bitrate bounds", () => {
    const codecs = [
      { mimeType: "video/VP8", clockRate: 90000 },
      { mimeType: "video/rtx", clockRate: 90000, sdpFmtpLine: "apt=96" },
      { mimeType: "video/VP9", clockRate: 90000, sdpFmtpLine: "profile-id=0" },
      {
        mimeType: "video/H264",
        clockRate: 90000,
        sdpFmtpLine:
          "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032",
      },
      {
        mimeType: "video/H264",
        clockRate: 90000,
        sdpFmtpLine:
          "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      },
    ] as RTCRtpCodec[];
    const ordered = orderVideoCodecs(codecs);
    expect(ordered.map((c) => `${c.mimeType}:${c.sdpFmtpLine ?? ""}`)).toEqual([
      "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032",
      "video/VP9:profile-id=0",
      "video/VP8:",
      "video/rtx:apt=96",
    ]);

    const sdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 102 103 96",
      "a=rtpmap:102 H264/90000",
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "a=rtpmap:103 rtx/90000",
      "a=fmtp:103 apt=102",
      "a=rtpmap:96 VP8/90000",
    ].join("\r\n");
    const tuned = tuneVideoBitrateSdp(sdp);
    expect(tuned).toContain(
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=2500;x-google-max-bitrate=30000",
    );
    expect(tuned).toContain("a=fmtp:103 apt=102\r\n");
    expect(tuneVideoBitrateSdp("v=0\r\n")).toBe("v=0\r\n");
  });
});

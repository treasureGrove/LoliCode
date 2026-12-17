import { webcrypto } from "node:crypto";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureWindowsDesktop } from "@/features/remote-assistance/desktopCapture";
import {
  inviteKeys,
  newInvite,
  otherRole,
  serverMessage,
  signalCrypto,
  turnTiersProtocol,
  type Role,
  type Signal,
} from "@/features/remote-assistance/protocol";
import { RemoteAssistanceSession } from "@/features/remote-assistance/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock(
  import("@/features/remote-assistance/desktopCapture"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    captureWindowsDesktop: vi.fn(),
  }),
);

const stun = { urls: ["stun:stun.example.test:3478"] };
const legacy = {
  urls: "turn:legacy.example.test",
  username: "legacy",
  credential: "legacy-key",
};
const shanghai = {
  urls: [
    "turn:sh.example.test?transport=udp",
    "turns:sh.example.test?transport=tcp",
  ],
  username: "sh",
  credential: "sh-key",
};
const seoul = {
  urls: ["turn:[2001:db8::1]:3478"],
  username: "sel",
  credential: "sel-key",
};
const tiers = [shanghai, seoul];
const joined = { type: "joined", ttlMs: 60_000, iceServers: [stun, legacy] };
const ready = { type: "peer-ready", ttlMs: 60_000, turnTiers: tiers };

class Socket {
  static OPEN = 1;
  static current: Socket;
  protocol = turnTiersProtocol;
  readyState = Socket.OPEN;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  send = vi.fn<(text: string) => void>();

  constructor(
    readonly url: string,
    readonly protocols: string,
  ) {
    Socket.current = this;
  }

  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

class Peer {
  static peers: Peer[] = [];
  readonly channel = {
    readyState: "connecting",
    send: vi.fn(),
    close: vi.fn(),
    bufferedAmount: 0,
  };
  connectionState = "new";
  signalingState = "stable";
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  onconnectionstatechange?: () => void;
  close = vi.fn();
  getStats = vi.fn(async () => new Map());
  addIceCandidate = vi.fn();
  addTrack = vi.fn(() => ({
    getParameters: () => ({ encodings: [{}] }),
    setParameters: vi.fn(),
  }));
  createDataChannel = () => this.channel;
  createOffer = () => ({ type: "offer", sdp: "v=0\r\n" });
  createAnswer = () => ({ type: "answer", sdp: "v=0\r\n" });

  constructor(readonly configuration: RTCConfiguration) {
    Peer.peers.push(this);
  }

  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
    this.signalingState =
      description.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
    this.signalingState =
      description.type === "offer" ? "have-remote-offer" : "stable";
  }

  setState(state: string) {
    this.connectionState = state;
    if (state === "connected") this.channel.readyState = "open";
    this.onconnectionstatechange?.();
  }
}

describe("remote assistance TURN fallback", () => {
  const sessions: RemoteAssistanceSession[] = [];

  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "begin_remote_assistance_input") return "lease";
      if (cmd === "remote_assistance_input_status") return true;
    });
    Peer.peers = [];
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) session.end();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  async function connect(
    role: Role,
    plan: object = ready,
    protocol = turnTiersProtocol,
  ) {
    const invite = newInvite();
    const keys = await inviteKeys(invite);
    const update = vi.fn();
    const session = new RemoteAssistanceSession(role, { update });
    sessions.push(session);
    await session.connect({
      invite,
      server: "wss://signal.example.test/signal",
      room: keys.room,
      ticket: "ticket",
      unattendedRequestId: "request",
    });
    const socket = Socket.current;
    expect(socket.protocols).toBe(turnTiersProtocol);
    socket.protocol = protocol;
    socket.onopen?.();
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({
      type: "join",
      room: keys.room,
      role,
      ticket: "ticket",
    });
    socket.receive(joined);
    socket.receive(plan);
    const counterparty = signalCrypto(keys, otherRole(role));
    let outbound = 1;
    return {
      session,
      update,
      receive: async (message: Signal) =>
        socket.receive(await counterparty.seal(message)),
      sent: async () => {
        await vi.waitFor(() =>
          expect(socket.send.mock.calls.length).toBeGreaterThan(outbound),
        );
        return counterparty.open(
          JSON.parse(socket.send.mock.calls[outbound++][0]),
        );
      },
    };
  }

  it("keeps capture and revokes the old input lease while trying one relay at a time", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const track = {
      readyState: "live",
      addEventListener: vi.fn(),
      stop: vi.fn(),
    };
    const stream = {
      getVideoTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
    const stop = vi.fn(async () => undefined);
    vi.mocked(captureWindowsDesktop).mockResolvedValue({
      stream,
      width: 1280,
      height: 720,
      format: { resolution: "720p", fps: 20 },
      stop,
    });
    const host = await connect("host");
    await host.receive({ type: "hello" });
    expect(await host.sent()).toMatchObject({ type: "description", epoch: 0 });
    const direct = Peer.peers[0];
    expect(direct.configuration).toEqual({
      iceServers: [stun],
      iceTransportPolicy: "all",
    });
    direct.setState("connected");
    await vi.waitFor(() =>
      expect(direct.channel.send).toHaveBeenCalledWith("input-enabled"),
    );

    direct.setState("failed");
    expect(await host.sent()).toMatchObject({ type: "description", epoch: 1 });
    const first = Peer.peers[1];
    expect(first.configuration).toEqual({
      iceServers: [shanghai],
      iceTransportPolicy: "relay",
    });
    expect(invoke).toHaveBeenCalledWith("end_remote_assistance_input", {
      token: "lease",
    });
    expect(direct.channel.send).toHaveBeenCalledWith("input-disabled");
    await host.receive({ type: "retry", epoch: 0 });
    await host.receive({
      type: "description",
      epoch: 1,
      description: { type: "answer", sdp: "v=0\r\n" },
    });
    await vi.waitFor(() =>
      expect(first.remoteDescription?.type).toBe("answer"),
    );
    expect(Peer.peers).toHaveLength(2);
    expect(stop).not.toHaveBeenCalled();

    // The socket handshake and Shanghai both have a 10s timer. Shanghai was last.
    const tenSecondTimers = timer.mock.calls.filter(
      ([, delay]) => delay === 10_000,
    );
    expect(tenSecondTimers).toHaveLength(2);
    (tenSecondTimers[1][0] as () => void)();
    expect(await host.sent()).toMatchObject({ type: "description", epoch: 2 });
    const second = Peer.peers[2];
    expect(second.configuration).toEqual({
      iceServers: [seoul],
      iceTransportPolicy: "relay",
    });
    for (const peer of Peer.peers)
      expect(peer.addTrack).toHaveBeenCalledWith(track, stream);
    expect(captureWindowsDesktop).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    second.setState("connected");
    expect(second.channel.send).not.toHaveBeenCalledWith("input-enabled");
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(([cmd]) => cmd === "begin_remote_assistance_input"),
    ).toHaveLength(1);

    second.setState("failed");
    await vi.waitFor(() =>
      expect(host.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ phase: "ended", error: "connectionFailed" }),
      ),
    );
    expect(Peer.peers).toHaveLength(3);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  const offer = (epoch: 0 | 1 | 2): Signal => ({
    type: "description",
    epoch,
    description: { type: "offer", sdp: "v=0\r\n" },
  });

  it.each([true, false])(
    "lets only the host create the next round (tiers=%s)",
    async (negotiated) => {
      const viewer = await connect(
        "viewer",
        negotiated ? ready : { type: "peer-ready", ttlMs: 60_000 },
      );
      expect(await viewer.sent()).toEqual({ type: "hello", mediaV1: true });
      await viewer.receive(offer(0));
      expect(await viewer.sent()).toMatchObject({
        type: "description",
        epoch: 0,
      });
      Peer.peers[0].setState("failed");
      expect(await viewer.sent()).toEqual({ type: "retry", epoch: 0 });
      expect(Peer.peers).toHaveLength(1);
      await viewer.receive(offer(1));
      expect(await viewer.sent()).toMatchObject({
        type: "description",
        epoch: 1,
      });
      expect(Peer.peers[1].configuration.iceServers).toEqual(
        negotiated ? [shanghai] : [stun, legacy],
      );

      if (negotiated) {
        Peer.peers[1].setState("failed");
        expect(await viewer.sent()).toEqual({ type: "retry", epoch: 1 });
        expect(Peer.peers).toHaveLength(2);
        await viewer.receive(offer(2));
        expect(await viewer.sent()).toMatchObject({
          type: "description",
          epoch: 2,
        });
        expect(Peer.peers[2].configuration.iceServers).toEqual([seoul]);
      } else {
        await viewer.receive(offer(2));
        await vi.waitFor(() =>
          expect(viewer.update).toHaveBeenLastCalledWith(
            expect.objectContaining({
              phase: "ended",
              error: "handshakeFailed",
            }),
          ),
        );
        expect(Peer.peers).toHaveLength(2);
      }
    },
  );

  it("rejects malformed tiers, a mismatched subprotocol and a skipped round", async () => {
    for (const turnTiers of [
      [shanghai],
      [shanghai, seoul, legacy],
      [shanghai, shanghai],
      [shanghai, { ...seoul, urls: ["stun:other.example.test"] }],
      [shanghai, { ...seoul, urls: ["turn:other.example.test:70000"] }],
      [shanghai, { ...seoul, username: "" }],
    ]) {
      expect(serverMessage.safeParse({ ...ready, turnTiers }).success).toBe(
        false,
      );
    }

    const noProtocol = await connect("viewer", ready, "");
    await vi.waitFor(() =>
      expect(noProtocol.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ phase: "ended", error: "handshakeFailed" }),
      ),
    );
    const viewer = await connect("viewer");
    await viewer.sent();
    await viewer.receive(offer(0));
    await viewer.sent();
    await viewer.receive(offer(2));
    await vi.waitFor(() =>
      expect(viewer.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ phase: "ended", error: "handshakeFailed" }),
      ),
    );
    expect(Peer.peers).toHaveLength(1);
  });
});

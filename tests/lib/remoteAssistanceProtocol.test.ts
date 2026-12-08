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
} from "@/features/remote-assistance/protocol";
import {
  RemoteAssistanceSession,
  selectedPath,
  setStreamQualityCap,
} from "@/features/remote-assistance/session";
import { captureWindowsDesktop } from "@/features/remote-assistance/desktopCapture";
import { readStreamStats } from "@/features/remote-assistance/streamStats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("@/features/remote-assistance/desktopCapture", () => ({
  captureWindowsDesktop: vi.fn(),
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

  it("awaits control release and restores the previous display before re-enabling input", async () => {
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
    const previous = {
      stream: trackStream(previousTrack),
      selection,
      stop: vi.fn(async () => {
        actions.push("stop capture");
      }),
    };
    const restored = {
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
      async (_id, _failure, display) => {
        actions.push("begin " + display);
        if (display === "2") throw new Error("unavailable display frame");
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
      sender,
      lease: "old-token",
      qualityAnnounced: true,
    });
    try {
      const change = (
        host as unknown as { switchDisplay(id: string): Promise<void> }
      ).switchDisplay("2");
      expect(actions).toEqual(["release input", "input-disabled"]);
      expect(previous.stop).not.toHaveBeenCalled();
      release();
      await change;
      expect(replaceTrack).toHaveBeenCalledWith(restoredTrack);
      expect(actions).toEqual([
        "release input",
        "input-disabled",
        "stop capture",
        "begin 2",
        "begin 1",
        "replace",
        JSON.stringify({ type: "display-list", ...selection, failed: true }),
        "grant input",
        "input-enabled",
        "input-capabilities:drag,text",
      ]);
    } finally {
      host.end();
      ua.mockRestore();
    }
  });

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

  it("applies a total sender ceiling, removes it on auto and refuses absent encodings", async () => {
    const parameters = {
      encodings: [{ maxBitrate: 500_000 }, { maxBitrate: 500_000 }],
    };
    const setParameters = vi.fn(async () => undefined);
    const sender = {
      getParameters: () => parameters,
      setParameters,
    } as unknown as RTCRtpSender;
    await setStreamQualityCap(sender, "4m");
    expect(parameters.encodings).toEqual([
      { maxBitrate: 2_000_000 },
      { maxBitrate: 2_000_000 },
    ]);
    await setStreamQualityCap(sender, "auto");
    expect(parameters.encodings).toEqual([{}, {}]);
    expect(setParameters).toHaveBeenCalledTimes(2);
    parameters.encodings.length = 0;
    await expect(setStreamQualityCap(sender, "8m")).rejects.toThrow();
  });
});

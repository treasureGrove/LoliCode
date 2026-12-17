import { afterEach, describe, expect, it, vi } from "vitest";
import { AdaptiveStream } from "@/features/remote-assistance/adaptiveStream";
import type { StreamStats } from "@/features/remote-assistance/protocol";
import { RemoteAssistanceSession } from "@/features/remote-assistance/session";
import { readStreamStats } from "@/features/remote-assistance/streamStats";

const healthy = {
  rttMs: 200,
  bitrateKbps: 4000,
  jitterMs: 5,
  lossPermille: 0,
  fps: 1,
};
const loss = { ...healthy, lossPermille: 60 };

describe("automatic sender ceilings", () => {
  it("needs sustained loss, ignores queued bursts and recovers gradually", () => {
    const policy = new AdaptiveStream();
    policy.observe(loss, 0);
    policy.observe(loss, 400);
    expect(policy.target).toBeUndefined();
    policy.observe(healthy, 2000);
    policy.observe(loss, 4000);
    expect(policy.target).toBeUndefined();
    policy.observe(loss, 6000);
    expect(policy.target).toEqual({ bitrate: 3400000, fps: 20 });
    for (let i = 1; i <= 12; i++) {
      policy.observe(healthy, 6000 + i * 2000);
      if (i === 3) expect(policy.target?.bitrate).toBe(3400000);
      if (i === 4) expect(policy.target?.bitrate).toBeGreaterThan(3400000);
    }
    expect(policy.target).toBeUndefined();
  });

  it("distinguishes queue growth with jitter from fixed latency and an idle desktop", () => {
    const policy = new AdaptiveStream();
    for (let i = 0; i < 4; i++)
      policy.observe({ ...healthy, fps: 0, bitrateKbps: 0 }, i * 2000);
    expect(policy.target).toBeUndefined();
    const congested = { ...healthy, rttMs: 350, jitterMs: 35 };
    policy.observe(congested, 8000);
    policy.observe(congested, 10000);
    expect(policy.target?.fps).toBe(20);
    for (let i = 1; i <= 12; i++)
      policy.observe({ ...healthy, lossPermille: null }, 10000 + i * 2000);
    expect(policy.target).toBeUndefined();
  });

  it("bounds repeated reductions and releases the ceiling on missing or expired feedback", () => {
    const policy = new AdaptiveStream();
    for (let i = 0; i < 20; i++) policy.observe(loss, 2000 * i);
    expect(policy.target).toEqual({ bitrate: 800000, fps: 15 });
    const missing = {
      rttMs: null,
      jitterMs: null,
      lossPermille: null,
      bitrateKbps: null,
      fps: null,
    };
    policy.observe(missing, 40000);
    policy.expire(44001);
    expect(policy.target).toBeUndefined();
    policy.observe(loss, 50000);
    policy.observe(loss, 58000);
    expect(policy.target).toBeUndefined();
  });

  it("prefers new video packets over lifetime byte totals after a track changes", () => {
    const report = new Map([
      [
        "old",
        {
          type: "inbound-rtp",
          kind: "video",
          id: "old",
          timestamp: 3000,
          lastPacketReceivedTimestamp: 500,
          bytesReceived: 9000000,
        },
      ],
      [
        "new",
        {
          type: "inbound-rtp",
          kind: "video",
          id: "new",
          timestamp: 3000,
          lastPacketReceivedTimestamp: 2999,
          bytesReceived: 10,
        },
      ],
    ]) as unknown as RTCStatsReport;
    expect(readStreamStats(report).sample?.id).toBe("new");
  });
});

function setup(bufferedAmount = 0) {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const host = new RemoteAssistanceSession("host", { update: vi.fn() });
  const wire: string[] = [];
  const channel = {
    readyState: "open",
    bufferedAmount,
    send: vi.fn((frame: string) => wire.push(frame)),
    close: vi.fn(),
    onmessage: undefined as ((e: { data: string }) => void) | undefined,
    onbufferedamountlow: undefined as (() => void) | undefined,
    onclose: undefined as (() => void) | undefined,
  };
  const sender = {
    getParameters: () => ({ encodings: [{}] }),
    setParameters: vi.fn(async (_params: RTCRtpSendParameters) => {}),
  };
  const peer = {
    connectionState: "connected",
    close: vi.fn(),
    getStats: async () => new Map(),
  };
  Object.assign(host, { sender, peer });
  const internal = host as unknown as {
    attachChannel(c: unknown): void;
    adapting?: Promise<void>;
    pollStream(p: unknown): Promise<void>;
    resetStreamState(): void;
    refreshChannel(): void;
  };
  internal.attachChannel(channel);
  const sample = (stats: StreamStats) => {
    now += 2000;
    channel.onmessage?.({
      data: JSON.stringify({ type: "stream-stats", ...stats }),
    });
    return internal.adapting;
  };
  const poll = async () => {
    await internal.pollStream(peer);
    await internal.adapting;
  };
  return { host, wire, channel, sender, sample, poll, internal };
}

describe("sender and feedback channel", () => {
  afterEach(() => vi.restoreAllMocks());

  it("serializes manual overrides behind pending automatic parameters and suppresses further limits", async () => {
    const { host, sender, sample } = setup();
    let release!: () => void;
    sender.setParameters.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await sample(loss);
    const pending = sample(loss);
    const manual = host.changeQuality("8m");
    expect(sender.setParameters).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([pending, manual]);
    await sample(loss);
    await sample(loss);
    expect(sender.setParameters).toHaveBeenCalledTimes(2);
    expect(sender.setParameters.mock.calls[1][0].encodings).toEqual([
      { maxBitrate: 8000000 },
    ]);
    host.end();
  });

  it("retries rejected sender parameters and clears an old cap on data channel closure", async () => {
    const { host, sender, sample, poll, channel } = setup();
    sender.setParameters.mockRejectedValueOnce(new Error("busy"));
    await sample(loss);
    await sample(loss);
    await poll();
    expect(sender.setParameters).toHaveBeenCalledTimes(2);
    expect(
      sender.setParameters.mock.calls[1][0].encodings[0].maxFramerate,
    ).toBe(20);
    channel.readyState = "closed";
    channel.onclose?.();
    await poll();
    expect(sender.setParameters.mock.calls[2][0].encodings).toEqual([{}]);
    host.end();
  });

  it("sends only the latest quality when the initial channel is full", async () => {
    const { host, channel, wire, sender } = setup(2049);
    await host.changeQuality("4m");
    await host.changeQuality("8m");
    expect(wire).toEqual([]);
    channel.bufferedAmount = 0;
    channel.onbufferedamountlow?.();
    channel.onbufferedamountlow?.();
    expect(wire.map((x) => JSON.parse(x).type)).toEqual([
      "stream-quality",
      "stream-options",
    ]);
    expect(JSON.parse(wire[0]).mode).toBe("8m");
    expect(sender.setParameters).toHaveBeenCalledTimes(2);
    host.end();
  });

  it("resends display and stream metadata after a reconnect without replaying any grants", () => {
    const { host, wire, channel, internal, sender } = setup();
    Object.assign(host, {
      nativeCapture: {
        selection: {
          selected: "1",
          displays: [{ id: "1", width: 800, height: 600 }],
        },
        stop: vi.fn(),
      },
    });
    wire.length = 0;
    internal.resetStreamState();
    internal.refreshChannel();
    expect(wire.map((x) => JSON.parse(x).type)).toEqual([
      "stream-quality",
      "display-list",
      "stream-options",
    ]);
    wire.length = 0;
    for (let i = 0; i < 3; i++) channel.onmessage?.({ data: "stream-sync-v1" });
    expect(wire.map((x) => JSON.parse(x).type)).toEqual([
      "stream-quality",
      "stream-options",
      "display-list",
    ]);
    expect(sender.setParameters).not.toHaveBeenCalled();
    host.end();
  });
});

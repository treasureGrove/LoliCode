import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaTransfer,
  type TransferIO,
} from "@/features/remote-assistance/mediaTransfer";
import { SessionMedia } from "@/features/remote-assistance/sessionMedia";
import { startDesktopAudio } from "@/features/remote-assistance/desktopAudio";
import {
  EncoderMonitor,
  prioritizeEfficientEncoders,
} from "@/features/remote-assistance/videoEncoder";

vi.mock("@/features/remote-assistance/desktopAudio", () => ({
  startDesktopAudio: vi.fn(),
}));
const grant = "1".repeat(32);
function wire() {
  const send = vi.fn<(value: string) => void>();
  const channel = {
    readyState: "open",
    send,
    bufferedAmount: 0,
    close: vi.fn(),
  } as unknown as RTCDataChannel;
  const receive = (payload: object) =>
    channel.onmessage?.({
      data: JSON.stringify({ grant, id: 1, ...payload }),
    } as MessageEvent);
  return { channel, send, receive };
}
const data = btoa("abcdefghijklmnopqrstuvwxyz".repeat(8000) + "🎧".length);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ipV8AAAAASUVORK5CYII=";
function io(): TransferIO {
  return {
    read: vi.fn(async (kind) =>
      kind === "image"
        ? { name: "clip.png", data: png }
        : { name: "测试.txt", data },
    ),
    save: vi.fn(async () => {}),
    cancel: vi.fn(),
  };
}
describe("grant bound ordered transfers", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });
  it.each([true, false])(
    "round trips file and PNG exactly (viewer sends %s)",
    async (send) => {
      const a = wire(),
        b = wire(),
        left = io(),
        right = io();
      a.send.mockImplementation((text) =>
        queueMicrotask(() => b.receive(JSON.parse(text))),
      );
      b.send.mockImplementation((text) =>
        queueMicrotask(() => a.receive(JSON.parse(text))),
      );
      const status = vi.fn();
      const host = new MediaTransfer(a.channel, grant, true, left, vi.fn());
      const viewer = new MediaTransfer(b.channel, grant, false, right, status);
      for (const [index, kind] of (["file", "image"] as const).entries()) {
        viewer.start(kind, send);
        await vi.waitFor(() =>
          expect(status).toHaveBeenLastCalledWith({ status: "done" }),
        );
        expect((send ? left : right).save).toHaveBeenCalledWith(
          kind,
          index + 1,
          expect.objectContaining({ data: kind === "file" ? data : png }),
        );
        status.mockClear();
      }
      expect(
        [...a.send.mock.calls, ...b.send.mock.calls].every(
          ([frame]) => new TextEncoder().encode(frame).length <= 16384,
        ),
      ).toBe(true);
      host.dispose();
      viewer.dispose();
    },
  );
  it("rejects stale grants, oversized files, paths, out of order chunks and malformed PNG", () => {
    const { channel, receive, send } = wire(),
      local = io();
    const host = new MediaTransfer(channel, grant, true, local, vi.fn());
    const offer = { type: "offer", kind: "file", name: "single", size: 3 };
    receive({ ...offer, grant: "0".repeat(32) });
    receive({ ...offer, size: 33554433 });
    receive({ ...offer, name: "../file" });
    expect(send).not.toHaveBeenCalled();
    receive(offer);
    receive({ type: "chunk", index: 1, data: "QUJD" });
    expect(JSON.parse(send.mock.calls.at(-1)![0]).code).toBe("invalid");
    receive(offer);
    receive({ ...offer, kind: "image", id: 2 });
    receive({ type: "chunk", id: 2, index: 0, data: "QUJD" });
    expect(JSON.parse(send.mock.calls.at(-1)![0]).code).toBe("invalid");
    expect(local.save).not.toHaveBeenCalled();
    host.dispose();
  });
  it("pauses at the high water mark and cancels stale native file prompts", async () => {
    const { channel, receive, send } = wire(),
      local = io();
    const host = new MediaTransfer(channel, grant, true, local, vi.fn());
    receive({ type: "get", kind: "file" });
    await Promise.resolve();
    Object.assign(channel, { bufferedAmount: 300000 });
    receive({ type: "ready" });
    expect(send).toHaveBeenCalledTimes(1);
    Object.assign(channel, { bufferedAmount: 0 });
    channel.onbufferedamountlow?.(new Event("bufferedamountlow"));
    expect(send.mock.calls.length).toBeGreaterThan(20);
    receive({ type: "done" });
    receive({ type: "get", id: 2, kind: "file" });
    const count = send.mock.calls.length;
    host.dispose();
    await Promise.resolve();
    expect(local.cancel).toHaveBeenCalledWith(2);
    expect(send.mock.calls).toHaveLength(count);
  });
  it("cancels a native save on timeout and suppresses late replies", async () => {
    vi.useFakeTimers();
    const { channel, receive, send } = wire(),
      local = io();
    let complete!: () => void;
    local.save = () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      });
    const host = new MediaTransfer(channel, grant, true, local, vi.fn());
    receive({ type: "offer", kind: "file", name: "one", size: 1 });
    receive({ type: "chunk", index: 0, data: "YQ==" });
    vi.advanceTimersByTime(120001);
    expect(local.cancel).toHaveBeenCalledWith(1);
    complete();
    await Promise.resolve();
    expect(JSON.parse(send.mock.calls.at(-1)![0]).code).toBe("timeout");
    host.dispose();
  });
});

describe("remote audio", () => {
  it("opens only after an explicit request and stops an in-flight startup after revocation", async () => {
    const host = new SessionMedia(true, () => true, vi.fn());
    const track = {} as MediaStreamTrack;
    const stop = vi.fn();
    const replaceTrack = vi.fn(async () => {});
    host.setSender({ replaceTrack } as unknown as RTCRtpSender);
    host.authorize(grant, "local");
    host.handle("audio-v1:fake:on");
    expect(startDesktopAudio).not.toHaveBeenCalled();
    vi.mocked(startDesktopAudio).mockResolvedValueOnce({ track, stop });
    host.handle("audio-v1:" + grant + ":on");
    host.revoke();
    await Promise.resolve();
    expect(stop).toHaveBeenCalledOnce();
    expect(replaceTrack).not.toHaveBeenCalled();
  });
  it("plays only with an active grant and pending request, mutes on release", () => {
    const track = { enabled: true } as MediaStreamTrack;
    const viewer = new SessionMedia(false, () => true, vi.fn());
    viewer.setReceiver(track);
    viewer.authorize(grant);
    viewer.handle("audio-capability-v1");
    viewer.handle("audio-v1:" + grant + ":on");
    expect(track.enabled).toBe(false);
    viewer.setAudio(true);
    viewer.handle("audio-v1:" + grant + ":on");
    expect(track.enabled).toBe(true);
    viewer.revoke();
    expect(track.enabled).toBe(false);
  });
});

describe("runtime video encoding", () => {
  const codecs = [
    { mimeType: "video/H264", clockRate: 90000 },
    { mimeType: "video/VP9", clockRate: 90000 },
    { mimeType: "video/rtx", clockRate: 90000 },
  ];
  const profile = {
    width: 1920,
    height: 1080,
    framerate: 60,
    bitrate: 8_000_000,
  };
  it("prefers a smooth efficient WebRTC encoder, leaving repair codecs last", async () => {
    const encodingInfo = vi.fn(async ({ video }) => ({
      supported: true,
      smooth: true,
      powerEfficient: video.contentType === "video/VP9",
    }));
    const list = await prioritizeEfficientEncoders(codecs, profile, {
      encodingInfo,
    } as unknown as MediaCapabilities);
    expect(list).toEqual([codecs[1], codecs[0], codecs[2]]);
    expect(encodingInfo).toHaveBeenCalledTimes(2);
  });
  it("uses previous ordering on unsupported platforms", async () => {
    const encodingInfo = vi.fn(async () => {
      throw new Error();
    });
    expect(
      await prioritizeEfficientEncoders(codecs, profile, {
        encodingInfo,
      } as unknown as MediaCapabilities),
    ).toEqual(codecs);
  });
  it("reports encode time by interval without treating a missing efficiency flag as software", () => {
    const monitor = new EncoderMonitor();
    const report = (framesEncoded: number, totalEncodeTime: number) =>
      new Map<string, unknown>([
        ["codec", { mimeType: "video/H264" }],
        [
          "out",
          {
            type: "outbound-rtp",
            kind: "video",
            codecId: "codec",
            id: "out",
            framesEncoded,
            totalEncodeTime,
          },
        ],
      ]) as unknown as RTCStatsReport;
    monitor.read(report(10, 0.02));
    expect(monitor.read(report(20, 0.06))).toMatchObject({
      codec: "H264",
      msPerFrame: 4,
      efficient: null,
    });
  });
});

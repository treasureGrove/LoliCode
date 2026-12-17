import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDesktopAudio } from "@/features/remote-assistance/desktopAudio";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const ipc = vi.mocked(invoke);
const never = new Promise<never>(() => {});
const token = "grant";
const audioId = "session";

class Track extends EventTarget {
  stop = vi.fn();
  readyState = "live";
}

function mockGenerator() {
  const write = vi.fn().mockResolvedValue(undefined);
  const abort = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn();
  const track = new Track();
  const generator = vi.fn().mockImplementation(() =>
    Object.assign(track, {
      writable: { getWriter: () => ({ write, abort }) },
    }),
  );
  const packet = vi.fn().mockImplementation(() => ({ close }));
  vi.stubGlobal("MediaStreamTrackGenerator", generator);
  vi.stubGlobal("AudioData", packet);
  return { write, abort, close, track, generator, packet };
}

function mockContext() {
  const track = new Track();
  const destination = { stream: { getAudioTracks: () => [track] } };
  const channels = [new Float32Array(2880), new Float32Array(2880)];
  const source = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  });
  const sources: ReturnType<typeof source>[] = [];
  const context = {
    state: "running",
    currentTime: 2,
    createMediaStreamDestination: () => destination,
    createBuffer: () => ({ getChannelData: (i: number) => channels[i] }),
    createBufferSource: () => {
      const node = source();
      sources.push(node);
      return node;
    },
    close: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockRejectedValue(new Error("suspended")),
  };
  vi.stubGlobal("MediaStreamTrackGenerator", undefined);
  vi.stubGlobal(
    "AudioContext",
    vi.fn().mockImplementation(() => context),
  );
  return { track, destination, channels, sources, context };
}

describe("session-scoped playback audio", () => {
  beforeEach(() => {
    ipc.mockReset();
    ipc.mockImplementation((name) => {
      if (name === "end_remote_desktop_audio") return Promise.resolve();
      return never;
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("writes stereo PCM one chunk at a time and tears down once on stop", async () => {
    const { generator, packet, write, abort, close, track } = mockGenerator();
    const ended = vi.fn();
    const bytes = new ArrayBuffer(1920);
    ipc.mockResolvedValueOnce(audioId).mockResolvedValueOnce(bytes);
    const audio = await startDesktopAudio(token, ended);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(generator).toHaveBeenCalledWith({ kind: "audio" });
    expect(ipc).toHaveBeenNthCalledWith(1, "begin_remote_desktop_audio", {
      token,
    });
    expect(ipc).toHaveBeenNthCalledWith(2, "remote_desktop_audio_chunk", {
      token,
      audioId,
    });
    expect(packet).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "s16",
        numberOfChannels: 2,
        numberOfFrames: 480,
        sampleRate: 48000,
        data: bytes,
      }),
    );
    expect(write).toHaveBeenCalledOnce();
    audio.stop();
    audio.stop();
    expect(
      ipc.mock.calls.filter(([name]) => name === "end_remote_desktop_audio"),
    ).toEqual([["end_remote_desktop_audio", { token, audioId }]]);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(ended).not.toHaveBeenCalled();
  });

  it("discards pending data after intentional stop", async () => {
    const { packet } = mockGenerator();
    let deliver: (data: ArrayBuffer) => void = () => {};
    ipc.mockResolvedValueOnce(audioId).mockReturnValueOnce(
      new Promise<ArrayBuffer>((resolve) => {
        deliver = resolve;
      }),
    );
    const ended = vi.fn();
    const audio = await startDesktopAudio(token, ended);
    audio.stop();
    deliver(new ArrayBuffer(4));
    await Promise.resolve();
    expect(packet).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
  });

  it.each([3, 11524])(
    "ends once on malformed or oversized packet (%i bytes)",
    async (size) => {
      const { track, write } = mockGenerator();
      const ended = vi.fn();
      ipc
        .mockResolvedValueOnce(audioId)
        .mockResolvedValueOnce(new ArrayBuffer(size));
      const audio = await startDesktopAudio(token, ended);
      await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
      audio.stop();
      expect(write).not.toHaveBeenCalled();
      expect(track.stop).toHaveBeenCalledOnce();
      expect(ipc).toHaveBeenLastCalledWith("end_remote_desktop_audio", {
        token,
        audioId,
      });
    },
  );

  it("releases the local track if authorization fails", async () => {
    const { track } = mockGenerator();
    ipc.mockRejectedValueOnce(new Error("denied"));
    await expect(startDesktopAudio(token, vi.fn())).rejects.toThrow("denied");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ipc).toHaveBeenCalledTimes(1);
  });

  it("keeps the fallback queue bounded and connects only to the media stream", async () => {
    const { context, channels, sources, destination } = mockContext();
    const samples = new Int16Array(5760);
    samples.set([-32768, 16384]);
    ipc
      .mockResolvedValueOnce(audioId)
      .mockResolvedValueOnce(samples.buffer)
      .mockResolvedValueOnce(samples.buffer);
    const audio = await startDesktopAudio(token, vi.fn());
    await vi.waitFor(() => expect(sources).toHaveLength(2));
    expect(channels[0][0]).toBe(-1);
    expect(channels[1][0]).toBe(0.5);
    expect(sources[0].stop).toHaveBeenCalledOnce();
    for (const source of sources) {
      expect(source.connect).toHaveBeenCalledWith(destination);
      expect(source.start).toHaveBeenCalledWith(2.03);
    }
    audio.stop();
    expect(sources[1].stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("does not start capture if the background audio sink cannot run", async () => {
    const { context } = mockContext();
    context.state = "suspended";
    await expect(startDesktopAudio(token, vi.fn())).rejects.toThrow(
      "suspended",
    );
    expect(context.close).toHaveBeenCalledOnce();
    expect(ipc).not.toHaveBeenCalled();
  });
});

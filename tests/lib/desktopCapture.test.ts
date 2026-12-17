import { invoke } from "@tauri-apps/api/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  availableWindowsCaptureFormats,
  captureWindowsDesktop,
  defaultWindowsCaptureFormat,
  type WindowsDesktopCapture,
} from "@/features/remote-assistance/desktopCapture";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const limits = {
  maxFps: 144,
  maxFrameBytes: 32 * 1024 * 1024,
  maxBytesPerSecond: 768 * 1024 * 1024,
};
const selection = {
  selected: "1",
  displays: [{ id: "1", width: 3840, height: 2160 }],
};

describe("Windows desktop capture formats", () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  it("offers only available size and frame rate combinations", () => {
    const capture: WindowsDesktopCapture = {
      stream: {} as MediaStream,
      width: 1280,
      height: 720,
      format: defaultWindowsCaptureFormat,
      selection,
      limits,
      stop: async () => {},
    };
    expect(availableWindowsCaptureFormats(capture)).toEqual([
      { resolution: "720p", fps: 20 },
      { resolution: "720p", fps: 30 },
      { resolution: "720p", fps: 60 },
      { resolution: "720p", fps: 144 },
      { resolution: "1080p", fps: 20 },
      { resolution: "1080p", fps: 30 },
      { resolution: "1080p", fps: 60 },
      { resolution: "original", fps: 20 },
    ]);
    expect(
      availableWindowsCaptureFormats({
        ...capture,
        limits: { ...limits, maxFps: 60 },
      }),
    ).not.toContainEqual({ resolution: "720p", fps: 144 });
    expect(
      availableWindowsCaptureFormats({ ...capture, limits: undefined }),
    ).toEqual([defaultWindowsCaptureFormat]);
  });

  it("writes NV12 frames and updates the capture rate on the same grant", async () => {
    const capture: WindowsDesktopCapture = {
      stream: {} as MediaStream,
      width: 1920,
      height: 1080,
      format: { resolution: "1080p", fps: 60 },
      encoding: "nv12",
      selection,
      limits,
      stop: async () => {},
    };
    const formats = availableWindowsCaptureFormats(capture);
    expect(formats).toContainEqual({ resolution: "1080p", fps: 144 });
    expect(formats).toContainEqual({ resolution: "original", fps: 60 });

    const created: Array<{ format?: string; codedWidth?: number; codedHeight?: number }> = [];
    vi.stubGlobal(
      "VideoFrame",
      class {
        constructor(_data: unknown, init: { format?: string; codedWidth?: number; codedHeight?: number }) {
          created.push(init);
        }
        close() {}
      },
    );
    const written: unknown[] = [];
    vi.stubGlobal(
      "MediaStreamTrackGenerator",
      class {
        kind = "video";
        writable = {
          getWriter: () => ({
            write: async (frame: unknown) => {
              written.push(frame);
            },
            abort: async () => {},
          }),
        };
        stop() {}
      },
    );
    vi.stubGlobal(
      "MediaStream",
      class {
        constructor(private readonly tracks: unknown[]) {}
        getVideoTracks() {
          return this.tracks;
        }
      },
    );

    const nv12Bytes = new ArrayBuffer((1920 * 1080 * 3) / 2);
    const reads: unknown[] = [];
    let deliver = () => {};
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "begin_remote_desktop_capture") {
        return {
          token: "nv12-token",
          width: 1920,
          height: 1080,
          fps: 60,
          format: { resolution: "1080p", fps: 60 },
          encoding: "nv12",
          limits,
          ...selection,
        };
      }
      if (command === "remote_desktop_capture_frame") {
        reads.push(args);
        if (reads.length === 1) return nv12Bytes;
        return new Promise<ArrayBuffer>((resolve) => {
          deliver = () => resolve(nv12Bytes);
        });
      }
      return undefined;
    });

    const active = await captureWindowsDesktop("request", vi.fn());
    expect(active.encoding).toBe("nv12");
    expect(active.format).toEqual({ resolution: "1080p", fps: 60 });
    expect(created.some((entry) => entry.format === "NV12" && entry.codedWidth === 1920 && entry.codedHeight === 1080)).toBe(true);
    expect(written.length).toBeGreaterThanOrEqual(1);
    const normal = { token: "nv12-token", includeCursor: true };
    expect(reads).toEqual([normal, normal]);
    for (const limit of [15, null, 20, 120, 0]) {
      const count = reads.length;
      active.setFrameLimit?.(limit);
      deliver();
      await vi.waitFor(() => expect(reads.length).toBe(count + 1));
      expect(reads.at(-1)).toEqual(
        limit === 15 || limit === 20 ? { ...normal, frameLimit: limit } : normal,
      );
    }
    expect(active.format).toEqual({ resolution: "1080p", fps: 60 });
    expect(invoke).toHaveBeenCalledTimes(reads.length + 1);
    await active.stop();
    deliver();
  });

  it("requires a raw-capable renderer before an advanced native capture", async () => {
    vi.stubGlobal("VideoFrame", undefined);
    await expect(
      captureWindowsDesktop("request", vi.fn(), undefined, {
        resolution: "720p",
        fps: 60,
      }),
    ).rejects.toThrow("remoteDesktopCaptureInvalidFormat");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("releases the grant when promised raw dimensions differ from the selected screen", async () => {
    vi.stubGlobal(
      "VideoFrame",
      class {
        close() {}
      },
    );
    vi.stubGlobal("MediaStreamTrackGenerator", class {});
    const format = { resolution: "original", fps: 20 } as const;
    vi.mocked(invoke)
      .mockResolvedValue(undefined)
      .mockResolvedValueOnce({
        token: "test-capture",
        width: 1280,
        height: 720,
        fps: 20,
        format,
        encoding: "bgrx",
        limits,
        ...selection,
      });
    await expect(
      captureWindowsDesktop("request", vi.fn(), "1", format),
    ).rejects.toThrow("remoteDesktopCaptureInvalidFormat");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("end_remote_desktop_capture", {
      token: "test-capture",
    });
  });
});

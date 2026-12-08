import { invoke } from "@tauri-apps/api/core";
import {
  remoteDisplaySelection,
  type RemoteDisplaySelection,
} from "./protocol";

export interface WindowsDesktopCapture {
  stream: MediaStream;
  selection?: RemoteDisplaySelection;
  stop(): Promise<void>;
}

interface FrameOutput {
  stream: MediaStream;
  write(bitmap: ImageBitmap): void | Promise<void>;
  stop(): void;
}

function makeFrameOutput(width: number, height: number): FrameOutput {
  const Generator = (
    window as Window & {
      MediaStreamTrackGenerator?: new (options: {
        kind: "video";
      }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
    }
  ).MediaStreamTrackGenerator;
  if (typeof Generator === "function" && typeof VideoFrame === "function") {
    // A hidden WebView2 can feed video frames directly without waiting for its canvas to paint.
    const track = new Generator({ kind: "video" });
    const writer = track.writable.getWriter();
    return {
      stream: new MediaStream([track]),
      async write(bitmap) {
        const frame = new VideoFrame(bitmap, {
          timestamp: Math.round(performance.now() * 1_000),
        });
        try {
          await writer.write(frame);
        } finally {
          frame.close();
        }
      },
      stop() {
        track.stop();
        void writer.abort().catch(() => undefined);
      },
    };
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Desktop capture is unavailable");
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  return {
    stream,
    write(bitmap) {
      context.drawImage(bitmap, 0, 0, width, height);
      track.requestFrame();
    },
    stop: () => track.stop(),
  };
}

export async function captureWindowsDesktop(
  requestId: string,
  onFailure: () => void,
  displayId?: string,
): Promise<WindowsDesktopCapture> {
  const descriptor = await invoke<{
    token: string;
    width: number;
    height: number;
    fps: number;
    displays?: unknown;
    selected?: unknown;
  }>("begin_remote_desktop_capture", { requestId, displayId });
  const { token, width, height, fps } = descriptor;
  let stopped = false;
  let output: FrameOutput | undefined;
  let stopping: Promise<void> | undefined;

  function stop() {
    if (stopping) return stopping;
    stopped = true;
    output?.stop();
    stopping = invoke<void>("end_remote_desktop_capture", { token }).catch(
      () => undefined,
    );
    return stopping;
  }

  async function readFrame(target: FrameOutput) {
    const data = await invoke<ArrayBuffer>("remote_desktop_capture_frame", {
      token,
    });
    if (stopped) return;
    const frame = await createImageBitmap(
      new Blob([data], { type: "image/jpeg" }),
    );
    try {
      if (!stopped) await target.write(frame);
    } finally {
      frame.close();
    }
  }

  async function nextFrame(target: FrameOutput) {
    try {
      while (!stopped) await readFrame(target);
    } catch {
      if (stopped) return;
      void stop();
      onFailure();
    }
  }

  try {
    if (!fps) throw new Error("Desktop capture is unavailable");
    const parsed = remoteDisplaySelection.safeParse(descriptor);
    if (displayId && (!parsed.success || parsed.data.selected !== displayId))
      throw new Error("The selected Windows display is unavailable");
    output = makeFrameOutput(width, height);
    await readFrame(output);
    void nextFrame(output);
    return { stream: output.stream, selection: parsed.data, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

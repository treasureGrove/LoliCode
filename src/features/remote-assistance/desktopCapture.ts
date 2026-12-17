import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import {
  remoteDisplaySelection,
  type RemoteDisplaySelection,
} from "./protocol";

const resolutions = ["720p", "1080p", "original"] as const;
const frameRates = [20, 30, 60, 144] as const;
const maxRawDimension = 8192;
const captureFormat = z.strictObject({
  resolution: z.enum(resolutions),
  fps: z.union(frameRates.map((rate) => z.literal(rate))),
});
const captureLimits = z.object({
  maxFps: z.number().int().min(2).max(144),
  maxFrameBytes: z
    .number()
    .int()
    .min(4)
    .max(32 * 1024 * 1024),
  maxBytesPerSecond: z
    .number()
    .int()
    .min(4)
    .max(768 * 1024 * 1024),
});
const captureToken = z.object({ token: z.string().min(1).max(128) });
const captureEncoding = z.enum(["jpeg", "bgrx", "nv12"]);
const captureDescriptor = captureToken.extend({
  width: z.number().int().min(1).max(maxRawDimension),
  height: z.number().int().min(1).max(maxRawDimension),
  fps: z.number().int().min(1).max(144),
  format: captureFormat.optional(),
  encoding: captureEncoding.optional(),
  limits: captureLimits.optional(),
});
export type WindowsCaptureFormat = z.infer<typeof captureFormat>;
export type WindowsCaptureLimits = z.infer<typeof captureLimits>;
export type WindowsCaptureEncoding = z.infer<typeof captureEncoding>;
export const defaultWindowsCaptureFormat = {
  resolution: "720p",
  fps: 20,
} as const satisfies WindowsCaptureFormat;

export interface WindowsDesktopCapture {
  stream: MediaStream;
  selection?: RemoteDisplaySelection;
  width: number;
  height: number;
  format: WindowsCaptureFormat;
  encoding?: WindowsCaptureEncoding;
  limits?: WindowsCaptureLimits;
  framesWritten?(): number;
  setCursorInVideo?(visible: boolean): void;
  setFrameLimit?(fps: number | null): void;
  stop(): Promise<void>;
}

interface FrameOutput {
  stream: MediaStream;
  write(source: ImageBitmap | VideoFrame): void | Promise<void>;
  stop(): void;
}

function frameGenerator() {
  return (
    globalThis as typeof globalThis & {
      MediaStreamTrackGenerator?: new (options: {
        kind: "video";
      }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
    }
  ).MediaStreamTrackGenerator;
}

function probeVideoFrameFormat(format: "BGRX" | "NV12", bytes: number) {
  if (
    typeof frameGenerator() !== "function" ||
    typeof VideoFrame !== "function"
  )
    return false;
  try {
    new VideoFrame(new Uint8Array(bytes), {
      format,
      codedWidth: 2,
      codedHeight: 2,
      timestamp: 0,
    }).close();
    return true;
  } catch {
    return false;
  }
}

export function supportsWindowsRawCapture() {
  return probeVideoFrameFormat("BGRX", 16);
}

export function supportsWindowsNv12Capture() {
  return probeVideoFrameFormat("NV12", 6);
}

const needsRawFrames = ({ resolution, fps }: WindowsCaptureFormat) =>
  resolution !== defaultWindowsCaptureFormat.resolution ||
  fps !== defaultWindowsCaptureFormat.fps;

function captureSize(
  width: number,
  height: number,
  resolution: WindowsCaptureFormat["resolution"],
) {
  if (resolution === "original") return { width, height };
  const [maxWidth, maxHeight] =
    resolution === "720p" ? [1280, 720] : [1920, 1080];
  if (width <= maxWidth && height <= maxHeight) return { width, height };
  return width * maxHeight >= height * maxWidth
    ? {
        width: maxWidth,
        height: Math.max(1, Math.floor((height * maxWidth) / width)),
      }
    : {
        width: Math.max(1, Math.floor((width * maxHeight) / height)),
        height: maxHeight,
      };
}

function fitsRawBudget(
  width: number,
  height: number,
  fps: number,
  limits: WindowsCaptureLimits,
  encoding: "bgrx" | "nv12" = "bgrx",
) {
  const alignedW = encoding === "nv12" ? width & ~1 : width;
  const alignedH = encoding === "nv12" ? height & ~1 : height;
  const bytes =
    encoding === "nv12"
      ? Math.floor((alignedW * alignedH * 3) / 2)
      : width * height * 4;
  return (
    alignedW >= 2 &&
    alignedH >= 2 &&
    alignedW <= maxRawDimension &&
    alignedH <= maxRawDimension &&
    fps <= limits.maxFps &&
    bytes <= limits.maxFrameBytes &&
    bytes * fps <= limits.maxBytesPerSecond
  );
}

export function availableWindowsCaptureFormats(
  capture: WindowsDesktopCapture,
): WindowsCaptureFormat[] {
  const { limits, selection, encoding } = capture;
  const display = selection?.displays.find(
    ({ id }) => id === selection.selected,
  );
  if (!display || !limits) return [defaultWindowsCaptureFormat];
  const rawEncoding = encoding === "nv12" ? "nv12" : "bgrx";
  return resolutions.flatMap((resolution) => {
    const size = captureSize(display.width, display.height, resolution);
    return frameRates.flatMap((fps) => {
      const format = { resolution, fps };
      return !needsRawFrames(format) ||
        fitsRawBudget(size.width, size.height, fps, limits, rawEncoding)
        ? [format]
        : [];
    });
  });
}

function makeFrameOutput(
  width: number,
  height: number,
  raw: boolean,
): FrameOutput {
  const Generator = frameGenerator();
  if (typeof Generator === "function" && typeof VideoFrame === "function") {
    // A hidden WebView2 can feed video frames directly without waiting for its canvas to paint.
    const track = new Generator({ kind: "video" });
    const writer = track.writable.getWriter();
    return {
      stream: new MediaStream([track]),
      async write(source) {
        const frame =
          source instanceof VideoFrame
            ? source
            : new VideoFrame(source, {
                timestamp: Math.round(performance.now() * 1_000),
              });
        try {
          await writer.write(frame);
        } finally {
          if (frame !== source) frame.close();
        }
      },
      stop() {
        track.stop();
        void writer.abort().catch(() => undefined);
      },
    };
  }

  if (raw) throw new Error("remoteDesktopCaptureInvalidFormat");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Desktop capture is unavailable");
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  return {
    stream,
    write(source) {
      context.drawImage(source, 0, 0, width, height);
      track.requestFrame();
    },
    stop: () => track.stop(),
  };
}

function isInvalidFormatError(error: unknown) {
  return (
    error === "remoteDesktopCaptureInvalidFormat" ||
    (error instanceof Error &&
      error.message.includes("remoteDesktopCaptureInvalidFormat"))
  );
}

export async function captureWindowsDesktop(
  requestId: string,
  onFailure: () => void,
  displayId?: string,
  format?: WindowsCaptureFormat,
): Promise<WindowsDesktopCapture> {
  const nv12Supported = supportsWindowsNv12Capture();
  const bgrxSupported = supportsWindowsRawCapture();
  const rawSupported = nv12Supported || bgrxSupported;

  if (format !== undefined) {
    const requested = captureFormat.parse(format);
    if (needsRawFrames(requested) && !rawSupported)
      throw new Error("remoteDesktopCaptureInvalidFormat");
    return startCaptureAttempt(
      requestId,
      onFailure,
      displayId,
      requested,
      nv12Supported,
      bgrxSupported,
    );
  }

  const candidates: WindowsCaptureFormat[] = rawSupported
    ? [
        { resolution: "1080p", fps: 60 },
        { resolution: "1080p", fps: 30 },
        defaultWindowsCaptureFormat,
      ]
    : [defaultWindowsCaptureFormat];

  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await startCaptureAttempt(
        requestId,
        onFailure,
        displayId,
        candidates[i],
        nv12Supported,
        bgrxSupported,
      );
    } catch (error) {
      lastError = error;
      if (i + 1 < candidates.length && isInvalidFormatError(error)) continue;
      throw error;
    }
  }
  throw lastError;
}

async function startCaptureAttempt(
  requestId: string,
  onFailure: () => void,
  displayId: string | undefined,
  requested: WindowsCaptureFormat,
  nv12Supported: boolean,
  bgrxSupported: boolean,
): Promise<WindowsDesktopCapture> {
  const rawSupported = nv12Supported || bgrxSupported;
  const preferredEncoding: WindowsCaptureEncoding | undefined = nv12Supported
    ? "nv12"
    : bgrxSupported
      ? "bgrx"
      : undefined;
  const response = await invoke<unknown>("begin_remote_desktop_capture", {
    requestId,
    displayId,
    format:
      needsRawFrames(requested) || preferredEncoding ? requested : undefined,
    preferredEncoding,
  });
  const { token } = captureToken.parse(response);
  let stopped = false;
  let includeCursor = true;
  let frameLimit: number | undefined;
  let framesWritten = 0;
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

  async function readFrame(
    target: FrameOutput,
    width: number,
    height: number,
    actualEncoding: WindowsCaptureEncoding,
  ) {
    const data = await invoke<ArrayBuffer>("remote_desktop_capture_frame", {
      token,
      includeCursor,
      ...(frameLimit === undefined ? {} : { frameLimit }),
    });
    if (stopped) return;
    const expectedBytes =
      actualEncoding === "nv12"
        ? Math.floor((width * height * 3) / 2)
        : width * height * 4;
    if (
      actualEncoding !== "jpeg" &&
      (!(data instanceof ArrayBuffer) || data.byteLength !== expectedBytes)
    )
      throw new Error("Invalid Windows desktop frame");
    const timestamp = Math.round(performance.now() * 1_000);
    const nv12Init = {
      format: "NV12" as const,
      codedWidth: width,
      codedHeight: height,
      timestamp,
      colorSpace: {
        primaries: "bt709" as const,
        transfer: "bt709" as const,
        matrix: "bt709" as const,
        fullRange: false,
      },
      transfer: [data],
    };
    const bgrxInit = {
      format: "BGRX" as const,
      codedWidth: width,
      codedHeight: height,
      timestamp,
      transfer: [data],
    };
    const frame =
      actualEncoding === "nv12"
        ? new VideoFrame(data, nv12Init)
        : actualEncoding === "bgrx"
          ? new VideoFrame(data, bgrxInit)
          : await createImageBitmap(new Blob([data], { type: "image/jpeg" }));
    try {
      if (!stopped) {
        await target.write(frame);
        framesWritten++;
      }
    } finally {
      frame.close();
    }
  }

  async function nextFrame(
    target: FrameOutput,
    width: number,
    height: number,
    actualEncoding: WindowsCaptureEncoding,
  ) {
    try {
      while (!stopped) await readFrame(target, width, height, actualEncoding);
    } catch {
      if (stopped) return;
      void stop();
      onFailure();
    }
  }

  try {
    const {
      width,
      height,
      fps,
      format: applied,
      encoding,
      limits,
    } = captureDescriptor.parse(response);
    const actualEncoding: WindowsCaptureEncoding =
      encoding ?? (needsRawFrames(requested) ? "bgrx" : "jpeg");
    const raw = actualEncoding !== "jpeg";
    const parsed = remoteDisplaySelection.safeParse(response);
    if (displayId && (!parsed.success || parsed.data.selected !== displayId))
      throw new Error("The selected Windows display is unavailable");
    if (
      (applied &&
        (applied.resolution !== requested.resolution ||
          applied.fps !== requested.fps ||
          applied.fps !== fps)) ||
      (actualEncoding === "nv12" && !nv12Supported) ||
      (actualEncoding === "bgrx" && !bgrxSupported && !nv12Supported) ||
      (actualEncoding === "jpeg" &&
        (needsRawFrames(requested) || width > 1280 || height > 720))
    )
      throw new Error("remoteDesktopCaptureInvalidFormat");
    if (raw) {
      const display = parsed.data?.displays.find(
        ({ id }) => id === parsed.data?.selected,
      );
      const size =
        display &&
        captureSize(display.width, display.height, requested.resolution);
      const expectedW =
        actualEncoding === "nv12" && size ? size.width & ~1 : size?.width;
      const expectedH =
        actualEncoding === "nv12" && size ? size.height & ~1 : size?.height;
      if (
        !applied ||
        !limits ||
        expectedW !== width ||
        expectedH !== height ||
        !fitsRawBudget(
          width,
          height,
          fps,
          limits,
          actualEncoding === "nv12" ? "nv12" : "bgrx",
        )
      )
        throw new Error("remoteDesktopCaptureInvalidFormat");
    }
    output = makeFrameOutput(width, height, raw);
    const track = output.stream.getVideoTracks()[0];
    if (raw && track) {
      track.contentHint =
        requested.resolution !== "original" && requested.fps >= 60
          ? "motion"
          : "detail";
    }
    await readFrame(output, width, height, actualEncoding);
    void nextFrame(output, width, height, actualEncoding);
    return {
      stream: output.stream,
      selection: parsed.data,
      width,
      height,
      format: applied ?? defaultWindowsCaptureFormat,
      encoding: rawSupported && applied && encoding ? actualEncoding : undefined,
      limits: rawSupported && applied && encoding ? limits : undefined,
      framesWritten: () => framesWritten,
      setCursorInVideo(visible) {
        includeCursor = visible;
      },
      setFrameLimit(limit) {
        // The selected format is the hard ceiling. Omit an inactive cap so
        // legacy readers and normal-speed captures keep their original request.
        frameLimit =
          limit !== null && Number.isInteger(limit) && limit >= 1 && limit < fps
            ? limit
            : undefined;
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

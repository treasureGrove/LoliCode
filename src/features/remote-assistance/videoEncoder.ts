export interface EncoderReport {
  codec: string;
  efficient: boolean | null;
  implementation?: string;
  msPerFrame?: number;
}

// Probe the WebRTC encoder for the actual capture profile. WebCodecs support
// alone does not tell us which encoder the peer connection will use.
export async function prioritizeEfficientEncoders(
  ordered: RTCRtpCodec[],
  profile: {
    width: number;
    height: number;
    framerate: number;
    bitrate: number;
  },
  api = navigator.mediaCapabilities,
): Promise<RTCRtpCodec[]> {
  if (!api?.encodingInfo) return ordered;
  const efficient = new Set<RTCRtpCodec>();
  const work = ordered
    .filter((codec) => /^video\/(h264|vp8|vp9|av1)$/i.test(codec.mimeType))
    .map(async (codec) => {
      const params = codec.sdpFmtpLine;
      const contentType = codec.mimeType + (params ? ";" + params : "");
      try {
        const info = await api.encodingInfo({
          type: "webrtc",
          video: { ...profile, contentType },
        });
        if (info.supported && info.smooth && info.powerEfficient)
          efficient.add(codec);
      } catch {
        /* Some WebViews only implement recording probes. */
      }
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(work),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 180);
    }),
  ]);
  clearTimeout(timer);
  return !efficient.size
    ? ordered
    : [
        ...ordered.filter((codec) => efficient.has(codec)),
        ...ordered.filter((codec) => !efficient.has(codec)),
      ];
}

interface EncoderSample {
  id: string;
  frames: number;
  seconds: number;
}
export class EncoderMonitor {
  private previous?: EncoderSample;
  read(report: RTCStatsReport): EncoderReport | undefined {
    const video = Array.from(report.values())
      .filter(
        (e) =>
          e.type === "outbound-rtp" &&
          (e.kind ?? e.mediaType) === "video" &&
          e.active !== false &&
          e.framesEncoded > 0 &&
          !/^video\/(rtx|red|ulpfec|flexfec)/i.test(
            report.get(e.codecId)?.mimeType ?? "",
          ),
      )
      .sort(
        (a, b) =>
          (b.lastPacketSentTimestamp ?? 0) - (a.lastPacketSentTimestamp ?? 0) ||
          b.framesEncoded - a.framesEncoded,
      )[0];
    if (!video) return;
    const codec = report.get(video.codecId)?.mimeType;
    if (typeof codec !== "string" || !/^video\/[a-z0-9.-]+$/i.test(codec))
      return;
    const prior = this.previous;
    this.previous = {
      id: video.id,
      frames: video.framesEncoded,
      seconds: video.totalEncodeTime,
    };
    const elapsed =
      prior &&
      prior.id === video.id &&
      video.framesEncoded > prior.frames &&
      video.totalEncodeTime >= prior.seconds
        ? ((video.totalEncodeTime - prior.seconds) * 1000) /
          (video.framesEncoded - prior.frames)
        : undefined;
    return {
      codec: codec.slice(6),
      efficient:
        typeof video.powerEfficientEncoder === "boolean"
          ? video.powerEfficientEncoder
          : null,
      implementation:
        typeof video.encoderImplementation === "string"
          ? video.encoderImplementation.slice(0, 80)
          : undefined,
      msPerFrame:
        elapsed !== undefined && Number.isFinite(elapsed)
          ? Math.round(elapsed * 10) / 10
          : undefined,
    };
  }
}

import { streamStatsLimits, type StreamStats } from "./protocol";

export interface InboundVideoSample {
  id: string;
  timestamp: number;
  bytes: number | null;
  received: number | null;
  lost: number | null;
  frames: number | null;
}

export interface OutboundVideoSample {
  id: string;
  timestamp: number;
  captured: number | null;
  encoded: number;
}

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function metric(field: keyof StreamStats, value: number | null): number | null {
  return value !== null &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= streamStatsLimits[field]
    ? Math.round(value)
    : null;
}

function delta(current: number | null, previous: number | null): number | null {
  return current !== null && previous !== null && current >= previous
    ? current - previous
    : null;
}

export function readHostVideoStats(
  report: RTCStatsReport,
  captured: number | null,
  previous?: OutboundVideoSample,
) {
  const outbound = Array.from(report.values()).find(
    (entry) =>
      entry.type === "outbound-rtp" &&
      (entry.kind ?? entry.mediaType) === "video" &&
      number(entry.framesEncoded) !== null,
  );
  if (
    !outbound ||
    typeof outbound.id !== "string" ||
    number(outbound.timestamp) === null
  )
    return;
  const sample: OutboundVideoSample = {
    id: outbound.id,
    timestamp: outbound.timestamp,
    captured,
    encoded: outbound.framesEncoded,
  };
  const elapsed =
    previous?.id === sample.id ? sample.timestamp - previous.timestamp : 0;
  const recent = previous && elapsed > 0 && elapsed <= 30_000;
  const captureDelta = recent
    ? delta(sample.captured, previous.captured)
    : null;
  const encodeDelta = recent ? delta(sample.encoded, previous.encoded) : null;
  const limit = outbound.qualityLimitationReason;
  return {
    sample,
    captureFps: metric(
      "fps",
      captureDelta === null ? null : (1000 * captureDelta) / elapsed,
    ),
    encodeFps: metric(
      "fps",
      encodeDelta === null ? null : (1000 * encodeDelta) / elapsed,
    ),
    limit:
      limit === "cpu" ||
      limit === "bandwidth" ||
      limit === "other" ||
      limit === "none"
        ? limit
        : null,
  };
}

export function readStreamStats(
  report: RTCStatsReport,
  previous?: InboundVideoSample,
) {
  const entries = Array.from(report.values());
  const video = entries
    .filter((entry) => {
      if (
        entry.type !== "inbound-rtp" ||
        (entry.kind ?? entry.mediaType) !== "video"
      )
        return false;
      const mime = report.get(entry.codecId)?.mimeType;
      return !/^video\/(?:rtx|red|ulpfec|flexfec(?:-03)?)$/i.test(
        typeof mime === "string" ? mime : "",
      );
    })
    .sort(
      (left, right) =>
        // A retired SSRC may have far more lifetime bytes than the new one.
        (number(right.lastPacketReceivedTimestamp) ?? 0) -
          (number(left.lastPacketReceivedTimestamp) ?? 0) ||
        (number(right.bytesReceived) ?? 0) - (number(left.bytesReceived) ?? 0),
    )[0];
  const videoTransport = video ? report.get(video.transportId) : undefined;
  const pairIds = videoTransport?.selectedCandidatePairId
    ? [videoTransport.selectedCandidatePairId]
    : entries
        .filter((entry) => entry.type === "transport")
        .map((entry) => entry.selectedCandidatePairId);
  const pairs = pairIds.flatMap((id) =>
    typeof id === "string" && report.get(id) ? [report.get(id)] : [],
  );
  const types = pairs.flatMap((pair) => [
    report.get(pair.localCandidateId)?.candidateType,
    report.get(pair.remoteCandidateId)?.candidateType,
  ]);
  const path = types.includes("relay")
    ? ("relay" as const)
    : types.length &&
        types.every((kind) => ["host", "srflx", "prflx"].includes(kind))
      ? ("direct" as const)
      : null;
  const roundTrip =
    pairs
      .map((pair) => number(pair.currentRoundTripTime))
      .find((value) => value !== null) ?? null;
  const jitter = number(video?.jitter);
  const sample: InboundVideoSample | undefined =
    video && typeof video.id === "string" && number(video.timestamp) !== null
      ? {
          id: video.id,
          timestamp: video.timestamp,
          bytes: number(video.bytesReceived),
          received: number(video.packetsReceived),
          lost: number(video.packetsLost),
          frames: number(video.framesDecoded),
        }
      : undefined;
  const elapsed =
    sample && previous?.id === sample.id
      ? sample.timestamp - previous.timestamp
      : 0;
  const recent = sample && previous && elapsed > 0 && elapsed <= 30_000;
  const bytes = recent ? delta(sample.bytes, previous.bytes) : null;
  const received = recent ? delta(sample.received, previous.received) : null;
  // Late-arriving packets can reduce the cumulative lost-packet counter.
  const lost =
    recent && sample.lost !== null && previous.lost !== null
      ? Math.max(0, sample.lost - previous.lost)
      : null;
  const decoded = recent ? delta(sample.frames, previous.frames) : null;
  const loss =
    received !== null && lost !== null && received + lost > 0
      ? (lost * 1_000) / (received + lost)
      : null;
  const stats: StreamStats = {
    rttMs: metric("rttMs", roundTrip === null ? null : roundTrip * 1_000),
    bitrateKbps: metric(
      "bitrateKbps",
      bytes === null ? null : (bytes * 8) / elapsed,
    ),
    lossPermille: metric("lossPermille", loss),
    jitterMs: metric("jitterMs", jitter === null ? null : jitter * 1_000),
    fps: metric(
      "fps",
      decoded === null
        ? number(video?.framesPerSecond)
        : (decoded * 1_000) / elapsed,
    ),
  };
  return { path, stats, sample };
}

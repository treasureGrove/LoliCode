import type { StreamStats } from "./protocol";

export const feedbackTimeoutMs = 6_000;

export interface StreamCeiling {
  bitrate: number;
  fps: number;
}

// WebRTC still estimates capacity and paces packets. Only constrain it after
// sustained receiver-side symptoms, never from the frame rate of a quiet desktop.
export class AdaptiveStream {
  private lastSample = -Infinity;
  private lastSignal = -Infinity;
  private baseline?: number;
  private poor = 0;
  private healthy = 0;
  private recoverySteps = 0;
  private ceiling?: StreamCeiling;

  get target() {
    return this.ceiling;
  }

  reset() {
    this.lastSample = this.lastSignal = -Infinity;
    this.baseline = this.ceiling = undefined;
    this.poor = this.healthy = this.recoverySteps = 0;
  }

  expire(now: number) {
    if (now - this.lastSignal > feedbackTimeoutMs) this.reset();
  }

  observe(
    { rttMs, lossPermille, jitterMs, bitrateKbps }: StreamStats,
    now: number,
  ) {
    // A burst of buffered reports after a stall is not a sequence of intervals.
    if (now - this.lastSample < 1_200) return;
    this.expire(now);
    this.lastSample = now;
    if (lossPermille !== null || (rttMs !== null && jitterMs !== null))
      this.lastSignal = now;
    if (rttMs !== null) {
      // Track the floor, letting a new stable route slowly establish its own RTT.
      this.baseline = Math.min(rttMs, (this.baseline ?? rttMs) + 4);
    }
    const excess = (rttMs ?? 0) - (this.baseline ?? 0);
    const congested =
      (lossPermille ?? 0) >= 30 || (excess >= 90 && (jitterMs ?? 0) >= 25);
    const clear =
      (lossPermille !== null || (rttMs !== null && jitterMs !== null)) &&
      (lossPermille ?? 0) <= 10 &&
      (jitterMs ?? 0) <= 20 &&
      excess < 60;
    this.poor = congested ? this.poor + 1 : 0;
    this.healthy = clear ? this.healthy + 1 : 0;
    if (this.poor >= 2) {
      this.poor = this.recoverySteps = 0;
      // Bound the receiver's influence. Very low throughput can just mean idle.
      const measured =
        bitrateKbps && bitrateKbps >= 500 ? bitrateKbps * 850 : 4_000_000;
      const previous = this.ceiling?.bitrate;
      const bitrate = Math.round(
        Math.max(
          800_000,
          previous
            ? Math.min(previous * 0.75, Math.max(previous * 0.5, measured))
            : Math.min(12_000_000, measured),
        ),
      );
      if (bitrate !== previous)
        this.ceiling = {
          bitrate,
          fps: bitrate <= 1_500_000 ? 15 : bitrate <= 4_000_000 ? 20 : 30,
        };
    } else if (this.ceiling && this.healthy >= 4) {
      this.healthy = 0;
      const { bitrate, fps } = this.ceiling;
      this.ceiling =
        ++this.recoverySteps >= 3 || bitrate >= 12_000_000
          ? undefined
          : { bitrate: Math.round(bitrate * 1.6), fps: Math.min(60, fps * 2) };
    }
  }
}

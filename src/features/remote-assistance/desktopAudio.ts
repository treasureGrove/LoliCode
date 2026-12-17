import { invoke } from "@tauri-apps/api/core";

const sampleRate = 48_000;
const frameBytes = 4; // Native PCM is interleaved little-endian stereo s16.
const maxChunkBytes = (sampleRate * frameBytes * 60) / 1_000;
const prebufferSeconds = 0.03;
const maxQueuedSeconds = 0.12;

export interface DesktopAudio {
  track: MediaStreamTrack;
  stop(): void;
}

interface AudioSink extends DesktopAudio {
  write(data: ArrayBuffer): Promise<void> | void;
}

function generatorSink(): AudioSink | undefined {
  const Generator = (
    globalThis as typeof globalThis & {
      MediaStreamTrackGenerator?: new (options: {
        kind: "audio";
      }) => MediaStreamTrack & { writable: WritableStream<AudioData> };
    }
  ).MediaStreamTrackGenerator;
  if (typeof Generator !== "function" || typeof AudioData !== "function")
    return;

  let track: InstanceType<typeof Generator> | undefined;
  try {
    // A background WebView can write audio without a running playback context.
    track = new Generator({ kind: "audio" });
    const writer = track.writable.getWriter();
    let nextTimestamp = 0;
    return {
      track,
      async write(data) {
        const frames = data.byteLength / frameBytes;
        const duration = (frames * 1_000_000) / sampleRate;
        const now = performance.now() * 1_000;
        if (
          !nextTimestamp ||
          Math.abs(now - nextTimestamp) > maxQueuedSeconds * 1_000_000
        ) {
          nextTimestamp = Math.max(nextTimestamp, now - duration);
        }
        const pcm = new AudioData({
          format: "s16",
          data,
          numberOfChannels: 2,
          numberOfFrames: frames,
          sampleRate,
          timestamp: Math.round(nextTimestamp),
          transfer: [data],
        });
        nextTimestamp += duration;
        try {
          await writer.write(pcm);
        } finally {
          pcm.close();
        }
      },
      stop() {
        track?.stop();
        void writer.abort().catch(() => {});
      },
    };
  } catch {
    // Some WebView versions expose only the video generator.
    track?.stop();
    return;
  }
}

// A suspended WebView must fail before opening the render endpoint, rather
// than leaving an unattended capture waiting for a future user gesture.
async function ensureRunning(context: AudioContext) {
  if (context.state === "running") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      context.resume(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("System audio suspended")),
          3_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function webAudioSink(ended: () => void): Promise<AudioSink> {
  const context = new AudioContext({ sampleRate, latencyHint: "interactive" });
  const scheduled = new Set<AudioBufferSourceNode>();
  let nextTime = 0;

  function discardQueued() {
    for (const source of scheduled) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    scheduled.clear();
    nextTime = 0;
  }

  try {
    await ensureRunning(context);
    if (context.state !== "running")
      throw new Error("System audio unavailable");
    const destination = context.createMediaStreamDestination();
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error("No audio track");
    context.onstatechange = () => {
      if (context.state !== "running") ended();
    };
    return {
      track,
      stop() {
        context.onstatechange = null;
        track.stop();
        discardQueued();
        void context.close().catch(() => {});
      },
      write(data) {
        const frames = data.byteLength / frameBytes;
        const now = context.currentTime;
        if (
          nextTime + frames / sampleRate - now > maxQueuedSeconds ||
          scheduled.size >= 32
        ) {
          discardQueued();
        }
        const pcm = new DataView(data);
        const buffer = context.createBuffer(2, frames, sampleRate);
        const left = buffer.getChannelData(0);
        const right = buffer.getChannelData(1);
        for (let i = 0; i < frames; i++) {
          left[i] = pcm.getInt16(i * frameBytes, true) / 32768;
          right[i] = pcm.getInt16(i * frameBytes + 2, true) / 32768;
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        // Never connect loopback audio to the local output (which would feed it back).
        source.connect(destination);
        source.onended = () => {
          scheduled.delete(source);
          source.disconnect();
        };
        if (nextTime <= now) nextTime = now + prebufferSeconds;
        source.start(nextTime);
        scheduled.add(source);
        nextTime += frames / sampleRate;
      },
    };
  } catch (error) {
    void context.close().catch(() => {});
    throw error;
  }
}

/** Only call for an explicit system-sound request on the current input grant. */
export async function startDesktopAudio(
  token: string,
  onEnded: () => void,
): Promise<DesktopAudio> {
  if (!token) throw new Error("Missing remote desktop grant");
  let audioId: string | undefined;
  let stopped = false;
  let started = false;
  const output = generatorSink() ?? (await webAudioSink(ended));

  function stop() {
    if (stopped) return;
    stopped = true;
    if (audioId) {
      void invoke("end_remote_desktop_audio", { token, audioId }).catch(
        () => {},
      );
    }
    output.track.removeEventListener("ended", ended);
    output.stop();
  }

  function ended() {
    if (stopped) return;
    stop();
    if (started) onEnded();
  }

  async function pull() {
    try {
      while (!stopped) {
        const data = await invoke<ArrayBuffer>("remote_desktop_audio_chunk", {
          token,
          audioId,
        });
        if (stopped) return;
        if (
          !(data instanceof ArrayBuffer) ||
          data.byteLength % frameBytes ||
          data.byteLength > maxChunkBytes
        ) {
          throw new Error("Invalid system audio packet");
        }
        if (data.byteLength) await output.write(data);
      }
    } catch {
      ended();
    }
  }

  try {
    if (output.track.readyState !== "live") throw new Error("No audio track");
    audioId = await invoke<string>("begin_remote_desktop_audio", { token });
    if (stopped && audioId) {
      void invoke("end_remote_desktop_audio", { token, audioId }).catch(
        () => {},
      );
    }
    if (!audioId || stopped || output.track.readyState !== "live") {
      throw new Error("System audio unavailable");
    }
    output.track.addEventListener("ended", ended);
    started = true;
    queueMicrotask(() => void pull());
    return { track: output.track, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

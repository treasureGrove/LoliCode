import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { CompanionMotion } from "./CompanionActor";
import {
  createPlayback,
  selectDecoder,
  transitionPlayback,
  type AmbientOffer,
  type PetVariant,
  type PlaybackInput,
  type VideoClip,
  type WalkOffer,
} from "./companionPlayback";
import "./companion-video-actor.css";

type BaseClip = "idle" | "pet" | "feed";

export interface CompanionVideoActorProps {
  /** Locally bundled clips sharing the poster's canvas, scale and foot position. */
  sources: Partial<Record<BaseClip, string>>;
  /** A new key offers one quiet activity; busy, hidden or reduced-motion offers are dropped. */
  ambient?: AmbientOffer;
  /** One-shot head-pat variation. The normal response remains the fallback. */
  petVariant?: PetVariant;
  walk?: WalkOffer;
  poster: string;
  sleepPoster?: string;
  motion: CompanionMotion;
  playbackKey?: string | number;
  alt: string;
  greetOnMount?: boolean;
}

type VideoPlayerProps = {
  source: string;
  clip: VideoClip;
  serial: number;
  ready: boolean;
  onReady: (serial: number, source: string) => void;
  onEnded: (serial: number, source: string) => void;
  onFailed: (serial: number, source: string) => void;
};

/** Owns one decoder. A new action gets a new element, so late events stay local. */
function VideoPlayer({
  source,
  clip,
  serial,
  ready,
  onReady,
  onEnded,
  onFailed,
}: VideoPlayerProps) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    // StrictMode can replay this effect on the same element after cleanup.
    if (video.getAttribute("src") !== source) video.setAttribute("src", source);
    let active = true;
    let firstFrame = false;
    let playRequest = 0;
    let frameRequest: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let remaining = 10_000;
    let timerStarted = 0;
    const loop = clip === "idle";

    const clearTimer = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      remaining = Math.max(0, remaining - (Date.now() - timerStarted));
    };
    const cancelFrame = () => {
      if (frameRequest !== null) {
        video.cancelVideoFrameCallback?.(frameRequest);
        frameRequest = null;
      }
    };
    const fail = () => {
      if (!active) return;
      active = false;
      clearTimer();
      cancelFrame();
      video.pause();
      onFailed(serial, source);
    };
    const armTimer = () => {
      if (!active || document.hidden || timer !== null || (firstFrame && loop))
        return;
      timerStarted = Date.now();
      timer = setTimeout(fail, remaining);
    };
    const markReady = () => {
      frameRequest = null;
      if (!active || firstFrame || document.hidden) return;
      firstFrame = true;
      clearTimer();
      // Normal completion comes from ended. This only bounds a broken/stalled clip.
      remaining = Number.isFinite(video.duration)
        ? Math.max(6_000, Math.min(30_000, video.duration * 1000 + 2_000))
        : 7_000;
      onReady(serial, source);
      armTimer();
    };
    const frameAvailable = () => {
      if (
        !active ||
        firstFrame ||
        document.hidden ||
        video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
      )
        return;
      if (typeof video.requestVideoFrameCallback === "function") {
        if (frameRequest === null)
          frameRequest = video.requestVideoFrameCallback(markReady);
      } else {
        markReady();
      }
    };
    const play = () => {
      if (!active || document.hidden) return;
      const request = ++playRequest;
      try {
        const playing = video.play();
        void playing?.catch(() => {
          // A visibility pause may abort an in-flight play request legitimately.
          if (active && !document.hidden && request === playRequest) fail();
        });
      } catch {
        fail();
      }
    };
    const ended = () => {
      if (!active || loop) return;
      active = false;
      clearTimer();
      cancelFrame();
      onEnded(serial, source);
    };
    const visibility = () => {
      if (document.hidden) {
        playRequest += 1;
        video.pause();
        clearTimer();
        cancelFrame();
      } else {
        play();
        frameAvailable();
        armTimer();
      }
    };

    video.muted = true;
    video.defaultMuted = true;
    video.addEventListener("loadeddata", frameAvailable);
    video.addEventListener("canplay", frameAvailable);
    video.addEventListener("playing", frameAvailable);
    video.addEventListener("ended", ended);
    video.addEventListener("error", fail);
    document.addEventListener("visibilitychange", visibility);
    play();
    frameAvailable();
    armTimer();

    return () => {
      active = false;
      clearTimer();
      cancelFrame();
      video.removeEventListener("loadeddata", frameAvailable);
      video.removeEventListener("canplay", frameAvailable);
      video.removeEventListener("playing", frameAvailable);
      video.removeEventListener("ended", ended);
      video.removeEventListener("error", fail);
      document.removeEventListener("visibilitychange", visibility);
      video.pause();
      // Clearing src before load releases the decoder without refetching its clip.
      video.removeAttribute("src");
      video.load();
    };
  }, [source, clip, serial, onReady, onEnded, onFailed]);

  return (
    <video
      ref={ref}
      className="lc-companion-video-clip"
      data-ready={ready}
      data-clip={clip}
      src={source}
      muted
      playsInline
      loop={clip === "idle"}
      preload="auto"
      controls={false}
      disablePictureInPicture
      aria-hidden="true"
      tabIndex={-1}
      draggable={false}
    />
  );
}

/** Plays verified local character footage; the matching poster is every fallback. */
export function CompanionVideoActor({
  sources,
  poster,
  sleepPoster,
  motion,
  playbackKey,
  ambient,
  petVariant,
  walk,
  alt,
  greetOnMount = false,
}: CompanionVideoActorProps) {
  const [reduced, setReduced] = useState(
    () =>
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  );
  const { idle, pet, feed } = sources;
  const { source: variantSource, fromSleep } = petVariant ?? {};
  const { key: ambientKey, source: ambientSource, interrupt } = ambient ?? {};
  const { source: walkSource, left } = walk ?? {};
  const input = useMemo<PlaybackInput>(
    () => ({
      motion,
      reduced,
      requestKey: playbackKey,
      idle,
      pet,
      feed,
      petVariant: variantSource
        ? { source: variantSource, fromSleep }
        : undefined,
      ambient:
        ambientKey !== undefined && ambientSource
          ? { key: ambientKey, source: ambientSource, interrupt }
          : undefined,
      walk: walkSource
        ? { source: walkSource, left: Boolean(left) }
        : undefined,
    }),
    [
      motion,
      reduced,
      playbackKey,
      idle,
      pet,
      feed,
      variantSource,
      fromSleep,
      ambientKey,
      ambientSource,
      interrupt,
      walkSource,
      left,
    ],
  );
  const [playback, dispatch] = useReducer(
    transitionPlayback,
    input,
    (initial) => createPlayback(initial, greetOnMount, document.hidden),
  );

  useEffect(() => {
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const changed = () => setReduced(Boolean(preference?.matches));
    changed();
    preference?.addEventListener?.("change", changed);
    return () => preference?.removeEventListener?.("change", changed);
  }, []);

  useLayoutEffect(() => {
    dispatch({ type: "configure", input, hidden: document.hidden });
  }, [input]);

  const onReady = useCallback((revision: number, source: string) => {
    dispatch({ type: "ready", revision, source });
  }, []);
  const onEnded = useCallback((revision: number, source: string) => {
    dispatch({ type: "ended", revision, source });
  }, []);
  const onFailed = useCallback((revision: number, source: string) => {
    dispatch({ type: "failed", revision, source });
  }, []);

  const decoder = selectDecoder(playback);
  const dozing = motion === "sleep" && Boolean(sleepPoster);
  const showSleepPoster = dozing || decoder?.fromSleep;

  return (
    <span
      className="lc-companion-video-actor"
      role="img"
      aria-label={alt}
      data-motion={motion}
      data-dozing={dozing || undefined}
      data-clip={decoder?.clip ?? "poster"}
      data-walking-left={decoder?.walkingLeft || undefined}
      data-video-ready={playback.ready}
      data-reduced-motion={reduced}
    >
      <img
        className="lc-companion-video-poster"
        src={showSleepPoster ? (sleepPoster ?? poster) : poster}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
      />
      {decoder && (
        <VideoPlayer
          key={playback.revision}
          source={decoder.source}
          clip={decoder.clip}
          serial={playback.revision}
          ready={playback.ready}
          onReady={onReady}
          onEnded={onEnded}
          onFailed={onFailed}
        />
      )}
    </span>
  );
}

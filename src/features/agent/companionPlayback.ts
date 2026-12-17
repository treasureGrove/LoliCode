import type { CompanionMotion } from "./CompanionActor";

type RequestKey = string | number;
type BaseClip = "idle" | "pet" | "feed";
export type VideoClip = BaseClip | "ambient";

export type PetVariant = { source: string; fromSleep?: boolean };
export type AmbientOffer = {
  key: RequestKey;
  source: string;
  interrupt?: boolean;
};
export type WalkOffer = { source: string; left: boolean };

export interface PlaybackInput {
  motion: CompanionMotion;
  reduced: boolean;
  requestKey?: RequestKey;
  idle?: string;
  pet?: string;
  feed?: string;
  petVariant?: PetVariant;
  ambient?: AmbientOffer;
  walk?: WalkOffer;
}

type Selection =
  | { clip: "poster" | "idle" | "feed" }
  | { clip: "pet"; variant?: PetVariant }
  | { clip: "ambient"; source: string };

export interface PlaybackState {
  input: PlaybackInput;
  selection: Selection;
  revision: number;
  ready: boolean;
  failed: ReadonlySet<string>;
}

type DecoderEvent = {
  type: "ready" | "ended" | "failed";
  revision: number;
  source: string;
};

export type PlaybackEvent =
  | { type: "configure"; input: PlaybackInput; hidden: boolean }
  | DecoderEvent;

const IDLE = { clip: "idle" } as const;
const POSTER = { clip: "poster" } as const;

export function selectDecoder(state: PlaybackState) {
  const { input, failed, selection } = state;
  let source: string | undefined;
  let fromSleep = false;
  let walkingLeft = false;
  switch (selection.clip) {
    case "poster":
      return null;
    case "idle":
      if (
        input.motion !== "drag" &&
        input.walk &&
        !failed.has(input.walk.source)
      ) {
        source = input.walk.source;
        walkingLeft = input.walk.left;
      } else {
        source = input.idle;
      }
      break;
    case "pet":
      if (selection.variant && !failed.has(selection.variant.source)) {
        source = selection.variant.source;
        fromSleep = Boolean(selection.variant.fromSleep);
      } else {
        source = input.pet;
      }
      break;
    case "feed":
      source = input.feed;
      break;
    case "ambient":
      source = selection.source;
      break;
  }
  if (!source || failed.has(source)) return null;
  return { clip: selection.clip, source, fromSleep, walkingLeft };
}

function interactiveRequest(input: PlaybackInput): Selection | undefined {
  if (input.motion === "feed") return { clip: "feed" };
  if (input.motion === "pet") return { clip: "pet", variant: input.petVariant };
}

function offerAmbient(
  state: PlaybackState,
  input: PlaybackInput,
  hidden: boolean,
  fresh: boolean,
) {
  const offer = input.ambient;
  return (
    fresh &&
    offer?.source &&
    !hidden &&
    !input.walk &&
    !state.failed.has(offer.source) &&
    (state.selection.clip === "idle" ||
      (state.selection.clip === "ambient" && offer.interrupt))
      ? { clip: "ambient", source: offer.source }
      : null
  ) satisfies Selection | null;
}

export function createPlayback(
  input: PlaybackInput,
  greetOnMount: boolean,
  hidden: boolean,
): PlaybackState {
  const selection: Selection =
    input.reduced || input.motion === "sleep"
      ? POSTER
      : (interactiveRequest(input) ??
        (greetOnMount && input.motion === "idle" && input.pet && !input.walk
          ? { clip: "pet" }
          : IDLE));
  const state: PlaybackState = {
    input,
    selection,
    revision: 0,
    ready: false,
    failed: new Set(),
  };
  const ambient =
    input.motion === "idle" && !input.reduced
      ? offerAmbient(state, input, hidden, true)
      : null;
  return ambient ? { ...state, selection: ambient } : state;
}

function replace(
  previous: PlaybackState,
  next: PlaybackState,
  restart = false,
): PlaybackState {
  const before = selectDecoder(previous);
  const after = selectDecoder(next);
  if (
    restart ||
    before?.clip !== after?.clip ||
    before?.source !== after?.source
  ) {
    return { ...next, revision: previous.revision + 1, ready: false };
  }
  return next;
}

export function transitionPlayback(
  state: PlaybackState,
  event: PlaybackEvent,
): PlaybackState {
  if (event.type !== "configure") {
    // All decoder messages target the exact mounted video. A replaced walking
    // source or completed action may still have a queued browser callback.
    const decoder = selectDecoder(state);
    if (event.revision !== state.revision || decoder?.source !== event.source)
      return state;
    if (event.type === "ready")
      return state.ready ? state : { ...state, ready: true };
    if (event.type === "ended")
      return decoder.clip === "idle"
        ? state
        : replace(state, { ...state, selection: IDLE });

    const { clip } = state.selection;
    const failed = new Set([...state.failed, event.source]);
    const fallback: Selection =
      clip === "pet" && state.selection.variant?.source === event.source
        ? state.input.pet && !failed.has(state.input.pet)
          ? { clip: "pet" }
          : IDLE
        : clip === "ambient" ||
            (clip === "pet" && state.input.motion === "idle") ||
            (clip === "idle" && event.source !== state.input.idle)
          ? IDLE
          : POSTER;
    return replace(state, { ...state, selection: fallback, failed });
  }

  const { input, hidden } = event;
  const previous = state.input;
  if (previous === input) return state;
  const keep = { ...state, input };
  const select = (selection: Selection, restart = false) =>
    replace(state, { ...keep, selection }, restart);

  // Explicit sleep and drag cancel one-shots. Restoring motion starts idle;
  // requests made during reduced motion are intentionally not queued.
  if (input.reduced || input.motion === "sleep") return select(POSTER);
  if (previous.reduced || input.motion === "drag") return select(IDLE);

  const request = interactiveRequest(input);
  if (request) {
    const newRequest =
      previous.motion !== input.motion ||
      previous.requestKey !== input.requestKey ||
      (input.motion === "feed"
        ? previous.feed !== input.feed
        : previous.pet !== input.pet ||
          previous.petVariant?.source !== input.petVariant?.source ||
          previous.petVariant?.fromSleep !== input.petVariant?.fromSleep);
    if (!newRequest) return replace(state, keep);
    // A tap while feeding must not cut off the bite or enqueue a late pet response.
    if (
      request.clip === "pet" &&
      state.selection.clip === "feed" &&
      selectDecoder(keep)
    )
      return replace(state, keep);
    return select(request, true);
  }

  // The UI may stop showing reaction feedback before the clip has ended.
  if (
    (state.selection.clip === "pet" || state.selection.clip === "feed") &&
    selectDecoder(keep)
  )
    return replace(state, keep);

  const ambient = offerAmbient(
    state,
    input,
    hidden,
    previous.ambient?.key !== input.ambient?.key,
  );
  if (ambient) return select(ambient, true);
  // Walk starts a new decoder even if a quiet activity was already playing.
  if (
    state.selection.clip === "ambient" &&
    input.ambient?.source &&
    !input.walk
  )
    return replace(state, keep);
  return select(IDLE);
}

import type { CompanionMotion } from "./CompanionActor";
import type { CompanionRest } from "./companionDocking";

type Place =
  | { kind: "standing" }
  | { kind: "traveling"; duration: number; left: boolean }
  | { kind: "napping" }
  | {
      kind: "docked";
      pose: CompanionRest;
      automatic: boolean;
      activity: "waiting" | "quiet" | "composer";
    }
  | { kind: "dragging" };

export type CompanionReaction =
  | { kind: "idle" }
  | { kind: "pet"; variant?: "heart" | "wake" }
  | { kind: "feed" };

type Ambient = { key: number; source: string };
type Behavior = {
  place: Place;
  /** Changes when a trip or perch is replaced; old timers cannot affect the new one. */
  visit: number;
  reaction: CompanionReaction;
  /** Distinguishes successive reactions, including two taps in one render. */
  reactionKey: number;
  ambient?: Ambient;
};

export type CompanionBehaviorEvent =
  | { type: "reset" }
  | { type: "travel"; duration: number; left: boolean }
  | { type: "travelFinished"; visit: number }
  | { type: "nap" }
  | { type: "cancelNap" }
  | { type: "dock"; pose: CompanionRest; automatic: boolean }
  | { type: "undock" }
  | { type: "drag" }
  | { type: "releaseDrag" }
  | { type: "quietRest"; visit: number }
  | { type: "composerFocus" }
  | { type: "ambient"; offer: Ambient }
  | { type: "clearAmbient" }
  | { type: "react"; reaction: CompanionReaction }
  | { type: "reactionFinished"; key: number };

const idle = { kind: "idle" } as const;
const standing = { kind: "standing" } as const;
export const initialCompanionBehavior: Behavior = {
  place: standing,
  visit: 0,
  reaction: idle,
  reactionKey: 0,
};

function at(state: Behavior, place: Place): Behavior {
  return { ...state, place, visit: state.visit + 1, ambient: undefined };
}

export function transitionCompanionBehavior(
  state: Behavior,
  event: CompanionBehaviorEvent,
): Behavior {
  const { place } = state;
  switch (event.type) {
    case "reset":
      return {
        ...at(state, standing),
        reaction: idle,
        reactionKey: state.reactionKey + 1,
      };
    case "travel":
      return place.kind === "standing" && state.reaction.kind === "idle"
        ? at(state, {
            kind: "traveling",
            duration: event.duration,
            left: event.left,
          })
        : state;
    case "travelFinished":
      return place.kind === "traveling" && event.visit === state.visit
        ? at(state, standing)
        : state;
    case "nap":
      return place.kind === "standing" && state.reaction.kind === "idle"
        ? at(state, { kind: "napping" })
        : state;
    case "cancelNap":
      return place.kind === "napping" ? at(state, standing) : state;
    case "dock":
      return place.kind === (event.automatic ? "standing" : "dragging")
        ? at(state, {
            kind: "docked",
            pose: event.pose,
            automatic: event.automatic,
            activity: "waiting",
          })
        : state;
    case "undock":
      return place.kind === "docked" ? at(state, standing) : state;
    case "drag":
      return place.kind === "dragging"
        ? state
        : {
            ...at(state, { kind: "dragging" }),
            reaction: idle,
            reactionKey: state.reactionKey + 1,
          };
    case "releaseDrag":
      return place.kind === "dragging" ? at(state, standing) : state;
    case "quietRest":
      return place.kind === "docked" &&
        place.activity === "waiting" &&
        event.visit === state.visit
        ? { ...state, place: { ...place, activity: "quiet" } }
        : state;
    case "composerFocus":
      return place.kind === "docked" &&
        place.pose === "lie" &&
        place.activity !== "composer"
        ? { ...state, place: { ...place, activity: "composer" } }
        : state;
    case "ambient":
      return place.kind === "standing" && state.reaction.kind === "idle"
        ? { ...state, ambient: event.offer }
        : state;
    case "clearAmbient":
      return state.ambient ? { ...state, ambient: undefined } : state;
    case "react":
      if (
        place.kind === "dragging" ||
        (event.reaction.kind !== "idle" && place.kind !== "standing") ||
        (state.reaction.kind === "feed" && event.reaction.kind === "pet") ||
        (state.reaction.kind === "idle" && event.reaction.kind === "idle")
      )
        return state;
      return {
        ...state,
        reaction: event.reaction,
        reactionKey: state.reactionKey + 1,
        ambient: undefined,
      };
    case "reactionFinished":
      return state.reaction.kind !== "idle" && event.key === state.reactionKey
        ? { ...state, reaction: idle }
        : state;
  }
}

export function companionBehaviorMotion(
  { place, reaction }: Behavior,
  sleeping: boolean,
): CompanionMotion {
  if (place.kind === "dragging") return "drag";
  if (sleeping || place.kind === "napping") return "sleep";
  return reaction.kind;
}

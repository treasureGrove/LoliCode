import { describe, expect, it } from "vitest";
import {
  companionBehaviorMotion,
  initialCompanionBehavior as start,
  transitionCompanionBehavior as next,
} from "@/features/agent/companionBehavior";

describe("companion behavior transitions", () => {
  it("rejects old trip and perch timers after the user picks a new place", () => {
    const trip = next(start, { type: "travel", duration: 600, left: true });
    const drag = next(trip, { type: "drag" });
    const first = next(drag, { type: "dock", pose: "lie", automatic: false });
    const second = next(next(first, { type: "drag" }), {
      type: "dock",
      pose: "lie",
      automatic: false,
    });
    expect(next(second, { type: "travelFinished", visit: trip.visit })).toBe(
      second,
    );
    expect(next(second, { type: "quietRest", visit: first.visit })).toBe(
      second,
    );
    const quiet = next(second, { type: "quietRest", visit: second.visit });
    const attentive = next(quiet, { type: "composerFocus" });
    expect(attentive.place).toMatchObject({
      kind: "docked",
      activity: "composer",
    });
    expect(next(attentive, { type: "quietRest", visit: second.visit })).toBe(
      attentive,
    );
  });

  it("cancels a reaction on drag and ignores its completion during a later reaction", () => {
    const feed = next(start, { type: "react", reaction: { kind: "feed" } });
    const drag = next(feed, { type: "drag" });
    expect(companionBehaviorMotion(drag, true)).toBe("drag");
    const idle = next(drag, { type: "releaseDrag" });
    const wake = next(idle, {
      type: "react",
      reaction: { kind: "pet", variant: "wake" },
    });
    expect(
      next(wake, { type: "reactionFinished", key: feed.reactionKey }),
    ).toBe(wake);
    expect(companionBehaviorMotion(wake, false)).toBe("pet");
    expect(
      companionBehaviorMotion(
        next(wake, { type: "reactionFinished", key: wake.reactionKey }),
        false,
      ),
    ).toBe("idle");
  });
});

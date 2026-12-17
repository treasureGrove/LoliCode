import { expect, it } from "vitest";
import {
  createPlayback,
  selectDecoder,
  transitionPlayback,
  type PlaybackInput,
} from "@/features/agent/companionPlayback";

it("ignores stale decoder callbacks even if a new session uses the same source", () => {
  const input: PlaybackInput = {
    motion: "idle",
    idle: "standing.webm",
    reduced: false,
  };
  const standing = createPlayback(input, false, false);
  const walk = transitionPlayback(standing, {
    type: "configure",
    input: { ...input, walk: { source: "trot.webm", left: false } },
    hidden: false,
  });
  const back = transitionPlayback(walk, {
    type: "configure",
    input,
    hidden: false,
  });
  const ready = transitionPlayback(back, {
    type: "ready",
    revision: back.revision,
    source: "standing.webm",
  });

  expect(ready.ready).toBe(true);
  for (const type of ["ready", "ended", "failed"] as const) {
    expect(
      transitionPlayback(ready, {
        type,
        revision: standing.revision,
        source: "standing.webm",
      }),
    ).toBe(ready);
    expect(
      transitionPlayback(ready, {
        type,
        revision: walk.revision,
        source: "trot.webm",
      }),
    ).toBe(ready);
  }
  expect(selectDecoder(ready)?.source).toBe("standing.webm");

  const walkAgain = transitionPlayback(ready, {
    type: "configure",
    input: walk.input,
    hidden: false,
  });
  expect(selectDecoder(walkAgain)?.source).toBe("trot.webm");
  expect(walkAgain.ready).toBe(false);
});

it("falls back to idle instead of poster when the mount greeting clip fails", () => {
  const input: PlaybackInput = {
    motion: "idle",
    idle: "standing.webm",
    pet: "greeting.webm",
    reduced: false,
  };
  const mounted = createPlayback(input, true, false);
  expect(selectDecoder(mounted)).toMatchObject({
    clip: "pet",
    source: "greeting.webm",
  });
  const recovered = transitionPlayback(mounted, {
    type: "failed",
    revision: mounted.revision,
    source: "greeting.webm",
  });
  expect(selectDecoder(recovered)).toMatchObject({
    clip: "idle",
    source: "standing.webm",
  });
});

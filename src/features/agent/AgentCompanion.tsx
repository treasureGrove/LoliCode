import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import {
  EyeOff,
  Fish,
  Heart,
  House,
  MessageSquare,
  Moon,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
// Preserve the resource-pack key; built-in footage is bundled as local assets.
import {
  companionIdle,
  companionGreeting,
  companionFeed,
  companionSnack,
  companionCurious,
  companionSit,
  companionLie,
  companionStretch,
  companionShake,
  companionDrowsy,
  companionTrot,
  companionSitFidget,
  companionLieAttentive,
  companionDreamTail,
  companionGiggle,
  companionHeart,
  companionRibbon,
  companionWake,
} from "@/features/agent/companionVideoSources";
import companion from "@/assets/atelier/companion.png?inline";
import companionPoster from "@/assets/atelier/companion-video-poster-v4.webp?inline";
import companionSleepPoster from "@/assets/atelier/companion-sleep-poster-v8.webp?inline";
import companionSitPoster from "@/assets/atelier/companion-sit-poster-v5.webp?inline";
import companionSitSleepPoster from "@/assets/atelier/companion-sit-sleep-poster-v8.webp?inline";
import companionLiePoster from "@/assets/atelier/companion-lie-poster-v5.webp?inline";
import companionLieSleepPoster from "@/assets/atelier/companion-lie-sleep-poster-v8.webp?inline";
import { useResourceImage } from "@/app/shell/ResourcePackProvider";
import { useInterfaceAppearance } from "@/hooks/useInterfaceAppearance";
import {
  useSecretaryActivity,
  type SecretaryOpenTarget,
} from "@/hooks/useSecretaryActivity";
import { CompanionVideoActor } from "./CompanionVideoActor";
import {
  companionBehaviorMotion,
  initialCompanionBehavior,
  transitionCompanionBehavior,
  type CompanionBehaviorEvent,
  type CompanionReaction,
} from "./companionBehavior";
import {
  COMPANION_DOCK_DISTANCE,
  COMPANION_REST_POSES,
  companionStandingPosition,
  findCompanionRestTarget,
  refreshCompanionDock,
  type CompanionDockTarget,
} from "./companionDocking";
import { useCompanionDocking } from "./useCompanionDocking";
import {
  advanceCompanionState,
  FEED_COOLDOWN_MS,
  interactWithCompanion,
  readCompanionState,
  saveCompanionState,
  type CompanionState,
} from "@/lib/companion";
import "./agent-companion.css";

const WIDTH = 192;
const HEIGHT = 250;
const MARGIN = 8;
const VIDEO_REACTION_MS = 5200;
const AUTONOMOUS_IDLE_MS = 75_000;
const AUTONOMOUS_INTERVAL_MS = 95_000;
const AUTONOMOUS_REST_MS = 26_000;
const AUTONOMOUS_FALLBACK_STEP = 64;
const REST_ACTIVITY_DELAY_MS = 12_000;
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const ACTIVE_CONTROLS =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]';
const MODAL_OVERLAYS = '[aria-modal="true"], dialog[open]';
const COMPANION_VIDEOS = {
  idle: companionIdle,
  pet: companionGreeting,
  feed: companionFeed,
};
const AMBIENT_VIDEOS = [
  companionSnack,
  companionStretch,
  companionShake,
  companionDrowsy,
  companionGiggle,
  companionRibbon,
  companionCurious,
].filter((source): source is string => Boolean(source));
const PET_VARIANTS = {
  heart: companionHeart ? { source: companionHeart } : undefined,
  wake: companionWake ? { source: companionWake, fromSleep: true } : undefined,
};
const COMPOSER_REACTION = companionLieAttentive
  ? {
      key: "composer-focus",
      source: companionLieAttentive,
      interrupt: true,
    }
  : undefined;
const REST_VIDEOS = {
  sit: {
    source: companionSit,
    poster: companionSitPoster,
    sleepPoster: companionSitSleepPoster,
    activity: companionSitFidget
      ? { key: "sit-fidget", source: companionSitFidget }
      : undefined,
  },
  lie: {
    source: companionLie,
    poster: companionLiePoster,
    sleepPoster: companionLieSleepPoster,
    activity: companionDreamTail
      ? { key: "dream-tail", source: companionDreamTail }
      : undefined,
  },
};
type Position = { x: number; y: number };
type Gesture = {
  kind: "pet" | "food";
  id: number;
  start: Position;
  origin: Position;
  moved: boolean;
  target: HTMLElement;
};

function clampPosition(position: Position): Position {
  return {
    x: Math.min(
      Math.max(MARGIN, position.x),
      Math.max(MARGIN, window.innerWidth - WIDTH - MARGIN),
    ),
    y: Math.min(
      Math.max(MARGIN, position.y),
      Math.max(MARGIN, window.innerHeight - HEIGHT - MARGIN),
    ),
  };
}

const homePosition = () =>
  clampPosition({ x: 82, y: window.innerHeight - HEIGHT - 42 });

/** A window-wide companion, independent of the project sidebar and navigation. */
export function AgentCompanion({
  onOpenSecretary,
}: { onOpenSecretary?: (target?: SecretaryOpenTarget) => void } = {}) {
  const { t } = useTranslation();
  const { appearance, setAppearance } = useInterfaceAppearance();
  const visible = appearance.companionVisible;
  const secretary = useSecretaryActivity(visible && Boolean(onOpenSecretary));
  const [pet, setPet] = useState(readCompanionState);
  const petRef = useRef(pet);
  const [position, setPosition] = useState(() =>
    pet.position ? clampPosition(pet.position) : homePosition(),
  );
  const positionRef = useRef(position);
  const [panelOpen, setPanelOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsCloseTimer = useRef<ReturnType<typeof setTimeout>>();
  const keepToolsOpen = () => {
    clearTimeout(toolsCloseTimer.current);
    setToolsOpen(true);
  };
  const scheduleToolsClose = () => {
    clearTimeout(toolsCloseTimer.current);
    toolsCloseTimer.current = setTimeout(() => setToolsOpen(false), 1000);
  };
  useEffect(() => () => clearTimeout(toolsCloseTimer.current), []);
  const carePanel = useRef<HTMLElement>(null);
  const [panelSize, setPanelSize] = useState({ width: 272, height: 326 });
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;
  const [feedback, setFeedback] = useState<string | null>("greeting");
  const [behavior, setBehavior] = useState(initialCompanionBehavior);
  const behaviorRef = useRef(behavior);
  function send(event: CompanionBehaviorEvent) {
    // Native events and timers can run before React renders the last transition.
    const last = behaviorRef.current;
    const next = transitionCompanionBehavior(last, event);
    if (next !== last) {
      behaviorRef.current = next;
      setBehavior(next);
    }
    return next;
  }
  const playHeartNext = useRef(false);
  const greetedOnReveal = useRef(false);
  const ambientSequence = useRef(0);
  const previousAmbient = useRef(-1);
  const ambientOfferedAt = useRef(0);
  const roamTimer = useRef<ReturnType<typeof setTimeout>>();
  const autoRestTimer = useRef<ReturnType<typeof setTimeout>>();
  const nextAutoRest = useRef(0);
  const lastWorkspaceInteraction = useRef(Date.now());
  const [now, setNow] = useState(Date.now);
  const [foodPosition, setFoodPosition] = useState<Position | null>(null);
  const [foodOverPet, setFoodOverPet] = useState(false);
  const sprite = useRef<HTMLButtonElement>(null);
  const sleepControl = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClickUntil = useRef(0);
  const lastInteraction = useRef(Date.now());
  const lastPersistedAt = useRef(Date.now());
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>();
  const reactionTimer = useRef<ReturnType<typeof setTimeout>>();
  const companionSource = useResourceImage("companion", companion);
  const builtInCompanion = companionSource === companion;
  const portraitSource = builtInCompanion ? companionPoster : companionSource;
  const cooldown =
    pet.lastFedAt > 0
      ? Math.max(0, Math.ceil((pet.lastFedAt + FEED_COOLDOWN_MS - now) / 1000))
      : 0;
  const docking = useCompanionDocking({
    enabled: visible && builtInCompanion,
    onFollow(next) {
      // The contact-point calculation has already checked the viewport. A
      // second, standing-size clamp would pull a resting pose off its surface.
      positionRef.current = next;
      setPosition((current) =>
        current.x === next.x && current.y === next.y ? current : next,
      );
    },
    onRelease(previous) {
      restoreStandingPose(previous);
    },
  });
  // The docking hook follows the actual element; the behavior owns the pose.
  const rest =
    behavior.place.kind === "docked" ? behavior.place.pose : undefined;
  const shouldGreetOnMount = !rest && !greetedOnReveal.current;
  useEffect(() => {
    if (!visible) greetedOnReveal.current = false;
    else if (!rest) greetedOnReveal.current = true;
  }, [visible, rest]);
  const dockVisit =
    behavior.place.kind === "docked" ? behavior.visit : undefined;

  function canOfferRestActivity() {
    return (
      !gesture.current &&
      !petRef.current.sleeping &&
      !panelOpenRef.current &&
      !document.hidden &&
      !window.matchMedia?.(REDUCED_MOTION).matches
    );
  }

  function updatePet(next: CompanionState, persist = true) {
    petRef.current = next;
    setPet(next);
    if (persist) {
      saveCompanionState(next);
      lastPersistedAt.current = Date.now();
    }
  }

  function moveTo(next: Position, persist = false) {
    const bounded = clampPosition(next);
    positionRef.current = bounded;
    setPosition(bounded);
    if (persist) updatePet({ ...petRef.current, position: bounded });
  }

  function stopRoaming() {
    const { place, visit } = behaviorRef.current;
    if (place.kind !== "traveling") return;
    clearTimeout(roamTimer.current);
    roamTimer.current = undefined;
    const painted = root.current?.getBoundingClientRect();
    if (painted?.width) moveTo({ x: painted.left, y: painted.top });
    send({ type: "travelFinished", visit });
  }

  function stopTemporaryRest() {
    clearTimeout(autoRestTimer.current);
    autoRestTimer.current = undefined;
    send({ type: "cancelNap" });
  }

  function markWorkspaceActivity() {
    lastWorkspaceInteraction.current = Date.now();
    stopRoaming();
  }

  function onWorkspaceActivity() {
    markWorkspaceActivity();
    const place = behaviorRef.current.place;
    if (place.kind === "napping") stopTemporaryRest();
  }

  function restoreStandingPose(previous: CompanionDockTarget) {
    const place = behaviorRef.current.place;
    const rememberPosition = place.kind === "docked" && !place.automatic;
    send({ type: "undock" });
    stopTemporaryRest();
    moveTo(companionStandingPosition(previous), rememberPosition);
    setFeedback(null);
  }

  function leaveDock() {
    const current = docking.dockRef.current;
    if (!current) return;
    docking.detach();
    restoreStandingPose(current);
  }

  function spaceIsQuiet() {
    return (
      canOfferRestActivity() &&
      !document.activeElement?.closest(ACTIVE_CONTROLS) &&
      !document.querySelector(MODAL_OVERLAYS)
    );
  }

  function seekRest(time: number) {
    const { place, reaction } = behaviorRef.current;
    if (place.kind === "traveling") {
      if (!spaceIsQuiet()) onWorkspaceActivity();
      return;
    }
    if (
      time < nextAutoRest.current ||
      time -
        Math.max(lastInteraction.current, lastWorkspaceInteraction.current) <
        AUTONOMOUS_IDLE_MS ||
      time - ambientOfferedAt.current < VIDEO_REACTION_MS ||
      place.kind !== "standing" ||
      docking.dockRef.current ||
      reaction.kind !== "idle" ||
      !spaceIsQuiet()
    )
      return;

    nextAutoRest.current = time + AUTONOMOUS_INTERVAL_MS;
    const from = positionRef.current;
    const target = findCompanionRestTarget(from);
    const anchor = clampPosition(petRef.current.position ?? homePosition());
    const step =
      anchor.x < window.innerWidth / 2
        ? AUTONOMOUS_FALLBACK_STEP
        : -AUTONOMOUS_FALLBACK_STEP;
    const destination = clampPosition(
      target
        ? companionStandingPosition(target)
        : {
            x: Math.abs(from.x - anchor.x) < 1 ? anchor.x + step : anchor.x,
            y: from.y,
          },
    );
    const arrive = (trip?: number) => {
      if (trip !== undefined) {
        const before = behaviorRef.current;
        if (send({ type: "travelFinished", visit: trip }) === before) return;
        roamTimer.current = undefined;
      }
      if (!spaceIsQuiet()) return;
      const fresh = target ? refreshCompanionDock(target) : null;
      if (
        target &&
        fresh &&
        Math.hypot(
          fresh.contact.x - target.contact.x,
          fresh.contact.y - target.contact.y,
        ) <= COMPANION_DOCK_DISTANCE &&
        docking.attach(fresh)
      ) {
        send({ type: "dock", pose: fresh.kind, automatic: true });
      } else {
        send({ type: "nap" });
      }
      const restVisit = behaviorRef.current.visit;
      const finish = () => {
        const current = behaviorRef.current;
        if (current.visit !== restVisit) return;
        if (
          current.place.kind === "napping" &&
          gesture.current?.kind === "pet" &&
          !gesture.current.moved
        ) {
          // A held tap still needs to wake the sleeping pose on release.
          autoRestTimer.current = setTimeout(finish, 1000);
          return;
        }
        // Keep an autonomous perch steady while the user is in the editor.
        // The usual focus reaction remains available on a composer perch.
        if (current.place.kind === "docked" && current.place.automatic) {
          if (
            !spaceIsQuiet() ||
            Date.now() - lastWorkspaceInteraction.current < 3000
          ) {
            autoRestTimer.current = setTimeout(finish, 5000);
            return;
          }
          leaveDock();
        } else stopTemporaryRest();
      };
      autoRestTimer.current = setTimeout(finish, AUTONOMOUS_REST_MS);
    };

    const distance = Math.hypot(destination.x - from.x, destination.y - from.y);
    if (distance < 3) {
      arrive();
      return;
    }
    const duration = Math.max(450, Math.min(1850, Math.round(distance * 5)));
    setFeedback(null);
    const trip = send({
      type: "travel",
      duration,
      left: destination.x < from.x,
    });
    moveTo(destination);
    roamTimer.current = setTimeout(() => arrive(trip.visit), duration);
  }

  function say(message: string, reaction?: CompanionReaction) {
    setFeedback(message);
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => setFeedback(null), 4500);
    if (!reaction) return;
    const last = behaviorRef.current;
    const next = send({ type: "react", reaction });
    if (next === last) return;
    clearTimeout(reactionTimer.current);
    if (reaction.kind === "idle") return;
    reactionTimer.current = setTimeout(
      () => send({ type: "reactionFinished", key: next.reactionKey }),
      builtInCompanion
        ? VIDEO_REACTION_MS
        : reaction.kind === "feed"
          ? 3200
          : 1800,
    );
  }

  function interact(action: "feed" | "pet" | "sleep" | "wake") {
    const wasDocked = Boolean(docking.dockRef.current);
    const behaviorBefore = behaviorRef.current;
    if (behaviorBefore.place.kind === "dragging") return;
    const wakesStanding =
      (action === "wake" || action === "pet") &&
      !wasDocked &&
      (petRef.current.sleeping || behaviorBefore.place.kind === "napping");
    onWorkspaceActivity();
    lastInteraction.current = Date.now();
    send({ type: "clearAmbient" });
    setNow(lastInteraction.current);
    if (
      action === "feed" &&
      petRef.current.lastFedAt > 0 &&
      Date.now() - petRef.current.lastFedAt < FEED_COOLDOWN_MS
    ) {
      say("cooldown");
      return;
    }
    let variant: "wake" | "heart" | undefined;
    if (builtInCompanion && behaviorBefore.reaction.kind !== "feed") {
      if (wakesStanding) variant = "wake";
      else if (action === "pet" && !wasDocked) {
        if (playHeartNext.current) variant = "heart";
        playHeartNext.current = !playHeartNext.current;
      }
    }
    if (action === "sleep") stopTemporaryRest();
    else leaveDock();
    updatePet(interactWithCompanion(petRef.current, action));
    say(
      action === "feed"
        ? "fed"
        : action === "pet"
          ? "petted"
          : action === "sleep"
            ? "sleeping"
            : "rested",
      action === "feed"
        ? { kind: "feed" }
        : action === "sleep"
          ? { kind: "idle" }
          : { kind: "pet", variant },
    );
  }

  function isOverPet(point: Position) {
    const box = sprite.current?.getBoundingClientRect();
    return Boolean(
      box &&
        point.x >= box.left &&
        point.x <= box.right &&
        point.y >= box.top &&
        point.y <= box.bottom,
    );
  }

  function finishGesture(cancelled = false) {
    const current = gesture.current;
    gesture.current = null;
    if (current) {
      lastInteraction.current = Date.now();
      send({ type: "clearAmbient" });
    }
    if (current?.moved) {
      suppressClickUntil.current = Date.now() + 400;
      if (current.kind === "pet") {
        const target = cancelled
          ? null
          : docking.findTarget(positionRef.current);
        if (target && docking.attach(target)) {
          send({ type: "dock", pose: target.kind, automatic: false });
          updatePet({
            ...interactWithCompanion(petRef.current, "wake"),
            position: clampPosition(companionStandingPosition(target)),
          });
          say(target.kind === "lie" ? "dockedLie" : "dockedSit");
        } else {
          send({ type: "releaseDrag" });
          moveTo(cancelled ? current.origin : positionRef.current, !cancelled);
          if (!cancelled) say("moved");
        }
      }
    }
    docking.clearTarget();
    if (current?.target.hasPointerCapture(current.id))
      current.target.releasePointerCapture(current.id);
    setFoodPosition(null);
    setFoodOverPet(false);
  }

  function startGesture(
    event: PointerEvent<HTMLButtonElement>,
    kind: Gesture["kind"],
  ) {
    if (event.button !== 0 || event.isPrimary === false || gesture.current)
      return;
    // A tap should leave the sleeping pose intact until the wake action starts.
    if (kind === "pet") markWorkspaceActivity();
    else onWorkspaceActivity();
    lastInteraction.current = Date.now();
    send({ type: "clearAmbient" });
    if (kind === "food" && cooldown > 0) return;
    gesture.current = {
      kind,
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin: positionRef.current,
      moved: false,
      target: event.currentTarget,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveGesture(event: PointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    if (event.pointerType === "mouse" && event.buttons === 0) {
      finishGesture(true);
      return;
    }
    const point = { x: event.clientX, y: event.clientY };
    const dx = point.x - current.start.x;
    const dy = point.y - current.start.y;
    if (!current.moved && Math.hypot(dx, dy) < 5) return;
    if (!current.moved && current.kind === "pet") {
      stopTemporaryRest();
      clearTimeout(reactionTimer.current);
      const resting = docking.dockRef.current;
      if (resting) {
        const liveBox = docking.settling
          ? root.current?.getBoundingClientRect()
          : undefined;
        const origin =
          liveBox && liveBox.width > 0 && liveBox.height > 0
            ? { x: liveBox.left, y: liveBox.top }
            : current.origin;
        // Keep the head under the pointer while picking up a wider lying pose.
        // A second drag may interrupt the release transition before its end.
        current.origin = {
          x: origin.x + (COMPANION_REST_POSES[resting.kind].width - WIDTH) / 2,
          y: origin.y,
        };
        docking.detach();
      }
      send({ type: "drag" });
    }
    current.moved = true;
    event.preventDefault();
    if (current.kind === "pet") {
      setPanelOpen(false);
      moveTo({ x: current.origin.x + dx, y: current.origin.y + dy });
      docking.findTarget(positionRef.current);
    } else {
      setFoodPosition(point);
      setFoodOverPet(isOverPet(point));
    }
  }

  function endGesture(event: PointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    const dropped = current.kind === "food" && current.moved;
    const accepted =
      dropped && isOverPet({ x: event.clientX, y: event.clientY });
    finishGesture();
    if (dropped) accepted ? interact("feed") : say("escaped");
  }

  function clickAction(action: "feed" | "pet") {
    if (Date.now() >= suppressClickUntil.current) interact(action);
  }

  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => {
      const time = Date.now();
      const current = petRef.current;
      if (current.lastFedAt > 0)
        setNow((previous) =>
          previous < current.lastFedAt + FEED_COOLDOWN_MS ? time : previous,
        );
      const shouldSleep =
        visible &&
        !current.sleeping &&
        !gesture.current &&
        time -
          Math.max(lastInteraction.current, lastWorkspaceInteraction.current) >=
          5 * 60_000;
      if (shouldSleep) {
        stopRoaming();
        stopTemporaryRest();
        clearTimeout(reactionTimer.current);
        send({ type: "react", reaction: { kind: "idle" } });
        send({ type: "clearAmbient" });
        updatePet(interactWithCompanion(current, "sleep", time));
      } else if (time - current.updatedAt >= 30_000) {
        updatePet(
          advanceCompanionState(current, time),
          time - lastPersistedAt.current >= 60_000,
        );
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [visible]);

  useEffect(() => {
    if (!visible || !builtInCompanion) return;
    const timer = setInterval(() => seekRest(Date.now()), 1000);
    const preference = window.matchMedia?.(REDUCED_MOTION);
    const onMotionPreference = () => {
      if (preference?.matches) onWorkspaceActivity();
    };
    preference?.addEventListener("change", onMotionPreference);
    return () => {
      clearInterval(timer);
      stopRoaming();
      stopTemporaryRest();
      preference?.removeEventListener("change", onMotionPreference);
    };
  }, [visible, builtInCompanion]);

  useEffect(() => {
    if (!visible || !builtInCompanion) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(
        () => {
          if (cancelled) return;
          const { place, reaction } = behaviorRef.current;
          if (
            AMBIENT_VIDEOS.length > 0 &&
            canOfferRestActivity() &&
            place.kind === "standing" &&
            !docking.dockRef.current &&
            reaction.kind === "idle" &&
            Date.now() - lastInteraction.current >= 20_000
          ) {
            const next =
              previousAmbient.current === -1
                ? Math.floor(Math.random() * AMBIENT_VIDEOS.length)
                : (previousAmbient.current + 1) % AMBIENT_VIDEOS.length;
            previousAmbient.current = next;
            ambientOfferedAt.current = Date.now();
            send({
              type: "ambient",
              offer: {
                key: ++ambientSequence.current,
                source: AMBIENT_VIDEOS[next],
              },
            });
          }
          schedule();
        },
        35_000 + Math.floor(Math.random() * 25_001),
      );
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [visible, builtInCompanion]);

  useEffect(() => {
    if (!visible || !rest || dockVisit === undefined) return;
    const timer = setTimeout(() => {
      const dock = docking.dockRef.current;
      if (
        !dock ||
        behaviorRef.current.visit !== dockVisit ||
        !canOfferRestActivity() ||
        (dock.kind === "lie" && dock.element.contains(document.activeElement))
      )
        return;
      send({ type: "quietRest", visit: dockVisit });
    }, REST_ACTIVITY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [visible, rest, dockVisit]);

  useLayoutEffect(() => {
    const panel = carePanel.current;
    if (!panelOpen || !panel) return;
    const measure = () => {
      const box = panel.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const next = {
        width: Math.ceil(box.width),
        height: Math.ceil(box.height),
      };
      setPanelSize((current) =>
        current.width === next.width && current.height === next.height
          ? current
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [panelOpen]);

  useEffect(() => {
    const onResize = () => {
      onWorkspaceActivity();
      finishGesture(true);
      if (docking.dockRef.current) docking.refresh();
      else {
        moveTo(positionRef.current);
        const current = petRef.current.position;
        if (current) {
          const bounded = clampPosition(current);
          if (bounded.x !== current.x || bounded.y !== current.y)
            updatePet({ ...petRef.current, position: bounded });
        }
      }
    };
    const onBlur = () => {
      onWorkspaceActivity();
      finishGesture(true);
      saveCompanionState(advanceCompanionState(petRef.current));
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        (event.key === "Enter" || event.key === " ") &&
        (event.target === sprite.current ||
          event.target === sleepControl.current)
      )
        markWorkspaceActivity();
      else onWorkspaceActivity();
      if (event.key === "Escape" && (gesture.current || panelOpenRef.current)) {
        // The shell also uses Escape to leave settings. Close our own active
        // interaction first, without navigating away from the current page.
        event.preventDefault();
        finishGesture(true);
        setPanelOpen(false);
      }
    };
    const noticeComposer = (input: EventTarget | null) => {
      const dock = docking.dockRef.current;
      if (
        dock?.kind === "lie" &&
        input instanceof HTMLTextAreaElement &&
        input.id === "agent-message" &&
        dock.element.contains(input) &&
        canOfferRestActivity()
      )
        send({ type: "composerFocus" });
    };
    const onOutside = (event: globalThis.PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        onWorkspaceActivity();
        setPanelOpen(false);
        // Dragging can leave the composer focused. A click need not emit focus.
        if (event.button === 0 && event.target === document.activeElement)
          noticeComposer(event.target);
      }
    };
    const onFocus = (event: FocusEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(ACTIVE_CONTROLS)
      )
        onWorkspaceActivity();
      noticeComposer(event.target);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onBlur);
    window.addEventListener("scroll", onWorkspaceActivity, true);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focus", onFocus, true);
    document.addEventListener("visibilitychange", onWorkspaceActivity);
    document.addEventListener("pointerdown", onOutside);
    return () => {
      const current = gesture.current;
      gesture.current = null;
      if (current?.target.hasPointerCapture(current.id))
        current.target.releasePointerCapture(current.id);
      saveCompanionState(advanceCompanionState(petRef.current));
      clearTimeout(feedbackTimer.current);
      clearTimeout(reactionTimer.current);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onBlur);
      window.removeEventListener("scroll", onWorkspaceActivity, true);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focus", onFocus, true);
      document.removeEventListener("visibilitychange", onWorkspaceActivity);
      document.removeEventListener("pointerdown", onOutside);
    };
  }, []);

  useEffect(() => {
    clearTimeout(feedbackTimer.current);
    clearTimeout(reactionTimer.current);
    if (!visible) finishGesture(true);
    send({ type: "reset" });
    playHeartNext.current = false;
    setFeedback(
      visible ? (petRef.current.sleeping ? "sleeping" : "greeting") : null,
    );
    lastInteraction.current = Date.now();
    lastWorkspaceInteraction.current = lastInteraction.current;
    nextAutoRest.current = 0;
    if (visible)
      feedbackTimer.current = setTimeout(() => setFeedback(null), 4500);
    if (!visible) {
      setPanelOpen(false);
      moveTo(petRef.current.position ?? homePosition());
    }
  }, [visible]);

  if (!visible) return null;

  const { place, reaction, reactionKey, ambient } = behavior;
  const travel = place.kind === "traveling" ? place : undefined;
  const dragging =
    place.kind === "dragging" ? "pet" : foodPosition ? "food" : null;
  const sleeping = pet.sleeping || place.kind === "napping";
  const status = sleeping
    ? "sleeping"
    : pet.satiety < 35
      ? "hungry"
      : pet.satiety > 85
        ? "full"
        : pet.mood > 70
          ? "happy"
          : "ready";
  const motion = companionBehaviorMotion(behavior, pet.sleeping);
  const restActivity = place.kind === "docked" ? place.activity : undefined;
  const ambientOffer = rest
    ? restActivity === "composer" && rest === "lie"
      ? COMPOSER_REACTION
      : restActivity === "quiet"
        ? REST_VIDEOS[rest].activity
        : undefined
    : ambient;
  const pose = rest ? COMPANION_REST_POSES[rest] : null;
  const characterWidth = pose?.width ?? WIDTH;
  const characterHeight = pose?.height ?? WIDTH;
  const rootHeight = characterHeight + 58;
  const panelWidth = Math.min(panelSize.width, window.innerWidth - 16);
  const panelHeight = Math.min(panelSize.height, window.innerHeight - 16);
  let panelLeft = position.x + (characterWidth - panelWidth) / 2;
  let panelTop = position.y - panelHeight - 12;
  if (panelTop < MARGIN) {
    if (window.innerWidth - (position.x + characterWidth) >= panelWidth + 20) {
      panelLeft = position.x + characterWidth + 12;
      panelTop = position.y + (rootHeight - panelHeight) / 2;
    } else if (position.x >= panelWidth + 20) {
      panelLeft = position.x - panelWidth - 12;
      panelTop = position.y + (rootHeight - panelHeight) / 2;
    } else panelTop = position.y + rootHeight + 12;
  }
  const panelStyle = {
    left: Math.max(
      MARGIN,
      Math.min(panelLeft, window.innerWidth - panelWidth - MARGIN),
    ),
    top: Math.max(
      MARGIN,
      Math.min(panelTop, window.innerHeight - panelHeight - MARGIN),
    ),
  };
  const toggleLabel = t("settings.atelier.hideCompanion");
  const runningLabel = t(
    secretary.running > 1
      ? "agentSecretary.companion.workingParallel"
      : "agentSecretary.companion.working",
    {
      count: secretary.running,
      defaultValue:
        secretary.running > 1
          ? "{{count}} 项并行执行中"
          : "正在跟进 {{count}} 项工作",
    },
  );
  const queuedLabel = t("agentSecretary.companion.queuedOnly", {
    count: secretary.queued,
    defaultValue: "{{count}} 项排队中",
  });
  const workQueue = secretary.running
    ? secretary.queued
      ? t("agentSecretary.companion.workQueue", {
          running: runningLabel,
          queued: queuedLabel,
          defaultValue: "{{running}} · {{queued}}",
        })
      : runningLabel
    : queuedLabel;
  const secretaryStatus =
    secretary.phase === "working"
      ? workQueue
      : t(`agentSecretary.companion.${secretary.phase}`, {
          defaultValue: {
            unknown: "工作状态暂未确认",
            idle: "和秘书聊聊",
            thinking: "正在梳理你的安排",
            waiting_permission: "有工作需要你授权",
            waiting_question: "有问题想请你决定",
            failed: "有工作需要你查看",
            completed: "工作有结果啦",
          }[secretary.phase],
        });
  const openSecretary = () => {
    onWorkspaceActivity();
    setPanelOpen(false);
    onOpenSecretary?.(secretary.target);
  };
  const pointerHandlers = {
    onPointerMove: moveGesture,
    onPointerUp: endGesture,
    onPointerCancel: () => finishGesture(true),
    onLostPointerCapture: () => {
      if (gesture.current) finishGesture(true);
    },
  };
  const bubbleMessage = foodOverPet
    ? "dropHint"
    : docking.target
      ? docking.target.kind === "lie"
        ? "dockHintLie"
        : "dockHintSit"
      : (feedback ??
        (rest ? (rest === "lie" ? "dockedLie" : "dockedSit") : status));
  const characterStyle = {
    left: position.x,
    top: position.y,
    width: characterWidth,
    height: rootHeight,
    "--companion-width": `${characterWidth}px`,
    "--companion-height": `${characterHeight}px`,
    "--companion-contact-y": `${20 + characterHeight * (pose?.contactY ?? 0.93)}px`,
    "--companion-rest-contact": `${(pose?.contactY ?? 0.93) * 100}%`,
    "--companion-travel-duration": `${travel?.duration ?? 0}ms`,
  } as CSSProperties;

  return (
    <div
      ref={root}
      className="lc-pet"
      data-visible={visible}
      data-sleeping={sleeping}
      data-reaction={
        reaction.kind === "feed"
          ? "eating"
          : reaction.kind === "pet"
            ? "happy"
            : "idle"
      }
      data-motion={motion}
      data-panel-open={panelOpen}
      data-tools-open={toolsOpen}
      onPointerEnter={keepToolsOpen}
      onPointerLeave={scheduleToolsClose}
      onFocusCapture={keepToolsOpen}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          scheduleToolsClose();
      }}
      data-dragging={dragging ?? undefined}
      data-roaming={travel ? true : undefined}
      data-autonomous={
        travel
          ? "moving"
          : place.kind === "napping" ||
              (place.kind === "docked" && place.automatic)
            ? "resting"
            : undefined
      }
      data-docked={rest}
      data-dock-id={docking.dock?.id}
      data-settling={docking.settling || undefined}
      data-work-state={secretary.phase}
      style={characterStyle}
    >
      {visible && (
        <>
          <div
            className="lc-pet-bubble"
            data-speaking={
              Boolean(feedback) ||
              foodOverPet ||
              Boolean(docking.target) ||
              Boolean(
                onOpenSecretary &&
                  !sleeping &&
                  !["idle", "unknown"].includes(secretary.phase),
              )
            }
            role="status"
            aria-live="polite"
          >
            {onOpenSecretary &&
            !sleeping &&
            !feedback &&
            !foodOverPet &&
            !docking.target &&
            !["idle", "unknown"].includes(secretary.phase)
              ? secretaryStatus
              : t(`companion.${bubbleMessage}`, { seconds: cooldown })}
          </div>
          <span id="companion-dock-status" className="sr-only" role="status">
            {rest &&
              `${t(`companion.${rest === "lie" ? "dockedLie" : "dockedSit"}`)} ${t("companion.leaveDockHint")}`}
          </span>
          <span className="lc-pet-shadow" aria-hidden="true" />
          <span className="lc-pet-aura" aria-hidden="true" />
          <button
            ref={sprite}
            type="button"
            className="lc-pet-character"
            data-food-over={foodOverPet}
            aria-label={t("companion.moveLabel")}
            aria-describedby={rest ? "companion-dock-status" : undefined}
            title={t(rest ? "companion.leaveDockHint" : "companion.dragHint")}
            onPointerDown={(event) => startGesture(event, "pet")}
            {...pointerHandlers}
            onClick={() => clickAction("pet")}
            onKeyDown={(event) => {
              const delta: Record<string, Position> = {
                ArrowLeft: { x: -16, y: 0 },
                ArrowRight: { x: 16, y: 0 },
                ArrowUp: { x: 0, y: -16 },
                ArrowDown: { x: 0, y: 16 },
              };
              const change = delta[event.key];
              if (change) {
                event.preventDefault();
                onWorkspaceActivity();
                lastInteraction.current = Date.now();
                send({ type: "clearAmbient" });
                leaveDock();
                moveTo(
                  {
                    x: positionRef.current.x + change.x,
                    y: positionRef.current.y + change.y,
                  },
                  true,
                );
              }
            }}
          >
            {builtInCompanion ? (
              <CompanionVideoActor
                key={rest ? `rest-${rest}` : "standing"}
                sources={
                  rest ? { idle: REST_VIDEOS[rest].source } : COMPANION_VIDEOS
                }
                poster={rest ? REST_VIDEOS[rest].poster : companionPoster}
                sleepPoster={
                  rest ? REST_VIDEOS[rest].sleepPoster : companionSleepPoster
                }
                alt={t("settings.atelier.companionAlt")}
                motion={rest && motion !== "sleep" ? "idle" : motion}
                playbackKey={reactionKey}
                petVariant={
                  !rest && reaction.kind === "pet" && reaction.variant
                    ? PET_VARIANTS[reaction.variant]
                    : undefined
                }
                ambient={ambientOffer}
                walk={
                  travel && companionTrot
                    ? { source: companionTrot, left: travel.left }
                    : undefined
                }
                greetOnMount={shouldGreetOnMount}
              />
            ) : (
              <img
                className="lc-pet-custom-character"
                src={companionSource}
                alt={t("settings.atelier.companionAlt")}
                draggable={false}
                decoding="async"
              />
            )}
            {motion === "sleep" && (
              <span className="lc-pet-zzz" aria-hidden="true">
                <span>z</span>
                <span>Z</span>
              </span>
            )}
            {reaction.kind !== "idle" && (
              <span className="lc-pet-hearts" aria-hidden="true">
                ♥ <span>♥</span> ♥
              </span>
            )}
            {foodOverPet && (
              <span className="lc-pet-drop-ring" aria-hidden="true" />
            )}
          </button>
          <div
            className="lc-pet-tools"
            role="toolbar"
            aria-label={t("companion.title")}
          >
            <button
              type="button"
              className="lc-pet-food"
              aria-label={t("companion.foodLabel")}
              aria-disabled={cooldown > 0}
              title={
                cooldown > 0
                  ? t("companion.cooldown", { seconds: cooldown })
                  : t("companion.feedHint")
              }
              onPointerDown={(event) => startGesture(event, "food")}
              {...pointerHandlers}
              onClick={() => clickAction("feed")}
            >
              <svg
                className="lc-pet-food-ring"
                viewBox="0 0 40 40"
                aria-hidden="true"
              >
                <circle
                  cx="20"
                  cy="20"
                  r="18"
                  pathLength="100"
                  strokeDasharray="100"
                  strokeDashoffset={100 * (1 - Math.min(1, cooldown / 30))}
                />
              </svg>
              <Fish size={21} aria-hidden="true" />
              {cooldown > 0 ? (
                <span className="lc-pet-food-counter">{cooldown}s</span>
              ) : (
                <span className="sr-only">{t("companion.feed")}</span>
              )}
            </button>
            <button
              ref={sleepControl}
              type="button"
              className="lc-pet-tool"
              aria-label={t(sleeping ? "companion.wake" : "companion.sleep")}
              title={t(sleeping ? "companion.wake" : "companion.sleep")}
              aria-pressed={sleeping}
              onClick={() => interact(sleeping ? "wake" : "sleep")}
            >
              {sleeping ? (
                <Sun size={16} aria-hidden="true" />
              ) : (
                <Moon size={16} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="lc-pet-tool"
              aria-label={t("companion.details")}
              title={t("companion.details")}
              aria-expanded={panelOpen}
              aria-controls="companion-care-panel"
              onClick={() => {
                onWorkspaceActivity();
                setPanelOpen(!panelOpen);
              }}
            >
              <Heart size={16} aria-hidden="true" />
            </button>
            {onOpenSecretary && (
              <button
                type="button"
                className="lc-pet-work"
                data-state={secretary.phase}
                onClick={openSecretary}
                aria-label={t(
                  secretary.attention
                    ? "agentSecretary.companion.openAttention"
                    : "agentSecretary.companion.open",
                  {
                    defaultValue: secretary.attention
                      ? "查看秘书待办"
                      : "打开 Loli 秘书",
                  },
                )}
                title={secretaryStatus}
              >
                <MessageSquare size={14} aria-hidden="true" />
                {secretary.attention > 0 && (
                  <strong aria-hidden="true">{secretary.attention}</strong>
                )}
              </button>
            )}
          </div>
          {panelOpen && (
            <section
              ref={carePanel}
              id="companion-care-panel"
              className="lc-pet-panel"
              aria-label={t("companion.title")}
              style={panelStyle}
            >
              <div className="lc-pet-panel-heading">
                <div className="lc-pet-panel-identity">
                  <span className="lc-pet-portrait" aria-hidden="true">
                    <img src={portraitSource} alt="" draggable={false} />
                  </span>
                  <span className="lc-pet-panel-name">
                    <strong>{t("companion.title")}</strong>
                    <span className="lc-pet-status">
                      <i data-sleeping={sleeping} />
                      {t(`companion.${status}`)}
                    </span>
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={t("companion.closeDetails")}
                  onClick={() => setPanelOpen(false)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <p className="lc-pet-subtitle">
                <Sparkles size={12} aria-hidden="true" />
                {t("companion.subtitle")}
              </p>
              {onOpenSecretary && (
                <button
                  type="button"
                  className="lc-pet-secretary-action"
                  onClick={openSecretary}
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  <span>{secretaryStatus}</span>
                </button>
              )}
              {(["satiety", "mood"] as const).map((stat) => (
                <div className="lc-pet-stat" key={stat}>
                  <label htmlFor={`companion-${stat}`}>
                    {t(`companion.${stat}`)}
                  </label>
                  <meter
                    id={`companion-${stat}`}
                    min={0}
                    max={100}
                    value={pet[stat]}
                  />
                  <span>{Math.round(pet[stat])}</span>
                </div>
              ))}
              <div className="lc-pet-affection">
                <Heart size={14} aria-hidden="true" />
                <span>{t("companion.affection")}</span>
                <strong>{Math.floor(pet.affection)}</strong>
                <small>
                  {t("companion.feedCount", { count: pet.feedCount })}
                </small>
              </div>
              <div className="lc-pet-panel-actions">
                <button type="button" onClick={() => interact("pet")}>
                  <Heart size={14} aria-hidden="true" />
                  {t("companion.pet")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    leaveDock();
                    moveTo(homePosition(), true);
                    setPanelOpen(false);
                  }}
                >
                  <House size={14} aria-hidden="true" />
                  {t("companion.resetPosition")}
                </button>
              </div>
              <p className="lc-pet-hint">{t("companion.careHint")}</p>
            </section>
          )}
          {foodPosition && (
            <span
              className="lc-pet-food-ghost"
              style={{ left: foodPosition.x, top: foodPosition.y }}
              aria-hidden="true"
            >
              <Fish size={32} />
            </span>
          )}
        </>
      )}
      <button
        type="button"
        className="lc-pet-hide"
        aria-label={toggleLabel}
        aria-expanded={visible}
        title={toggleLabel}
        onClick={() => setAppearance({ companionVisible: false })}
      >
        <EyeOff size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

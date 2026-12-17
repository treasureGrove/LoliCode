// Selected by Vite for the target platform; macOS WebKit needs HEVC with alpha.
export { default as companionIdle } from "@/assets/atelier/companion-idle-video-v4.macos.mov";
export { default as companionGreeting } from "@/assets/atelier/companion-greeting-video-v4.macos.mov";
export { default as companionFeed } from "@/assets/atelier/companion-feed-video-v4.macos.mov";
export { default as companionSnack } from "@/assets/atelier/companion-snack-video-v4.macos.mov";
export { default as companionCurious } from "@/assets/atelier/companion-curious-video-v4.macos.mov";
export { default as companionSit } from "@/assets/atelier/companion-sit-video-v5.macos.mov";
export { default as companionLie } from "@/assets/atelier/companion-lie-video-v5.macos.mov";

// Optional v6/v7/v9 clips stay omitted on macOS until encoded to HEVC-with-alpha
// via `python3 scripts/build/prepare-companion-macos.py`, avoiding broken VP9 alpha.
export const companionStretch: string | undefined = undefined;
export const companionShake: string | undefined = undefined;
export const companionDrowsy: string | undefined = undefined;
export const companionTrot: string | undefined = undefined;
export const companionSitFidget: string | undefined = undefined;
export const companionLieAttentive: string | undefined = undefined;
export const companionDreamTail: string | undefined = undefined;
export const companionGiggle: string | undefined = undefined;
export const companionHeart: string | undefined = undefined;
export const companionRibbon: string | undefined = undefined;
export const companionWake: string | undefined = undefined;

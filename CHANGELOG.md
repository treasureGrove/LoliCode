# LoliCode Changelog

LoliCode release information is maintained independently in this repository. Published packages are available from the [LoliCode website](https://lolicode.com/) and [public LoliCode Releases](https://github.com/treasureGrove/LoliCode-Releases/releases).

## [1.2.1](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.1) — 2026-12-22

- Introduce a persistent single-process DeepSeek Harness daemon (`HarnessDaemon`) and dynamic gateway (`HarnessGatewayHub`) to reduce pre-response latency, support mid-run model switching, and serve in-daemon history reads.
- Fix legacy per-session Harness directory migration and cold-read fallback so existing session transcripts remain accessible without falling back to snapshot-only mode.
- Fix remote desktop PC-to-PC connectivity (host readiness, desktop peer listing, and dual-PC signaling/ICE reliability).
- Fix text selection highlight contrast across light/dark themes and sidebar selection styles.

## [1.2.0](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.2.0) — 2026-12-18

- Add remote desktop assistance with desktop audio, clipboard sync, file transfer, tiered TURN relays, and Android companion handoff (matching Android `0.1.0-alpha.5`).
- Upgrade the desktop companion to v6–v9 animations with a playback state machine and macOS fallback, and add a first-run setup wizard, favorite page navigation, and a model value frontier ranking.
- Upgrade the bundled DeepSeek Harness runtime to `0.3.0-rc.3` with chat import and richer PDF/document previews.
- Fix Windows auto-launch, unified tray behavior, DXGI/GDI capture, Android file picker lifecycle, official plugin upgrades, PDF scroll/selection sync, startup data recovery exit, and complete `zh`/`zh-TW`/`en`/`ja` localization coverage.

## [1.1.6](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.1.6) — 2026-12-01

- Use requests attributed to the Agent session to report token usage, cache hits, request counts and cost.
- Add standard pricing for Gemini 4 Neon so existing requests with recorded usage can receive missing cost estimates.

## [1.1.5](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.1.5) — 2026-11-27

- Redesign the Channel Center to show app connections, gateway status, and published models together. Refresh these statuses after a backup restore.
- Show subtask progress in Agent conversations. Add opt-in translation of expanded reasoning with a choice of provider and target language.
- Update DeepSeek Harness to 0.2.2-rc.5, restore access to legacy project secretaries, and improve subagent transcript loading and recovery.
- Improve Claude Desktop model routing and keep previous route IDs usable. Add a typing indicator to Tavern and fix the empty conversation display.
- Improve Windows installer and portable ZIP compression and omit frame-forwarding binaries for other architectures.

## [1.1.4](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.1.4) — 2026-11-18

- OpenRouter requests identify LoliCode while preserving custom request headers.
- [1.1.3](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.1.3) introduced the DeepSeek Harness plugin marketplace, improved the workspace and reduced Windows download sizes.
- [1.1.2](https://github.com/treasureGrove/LoliCode-Releases/releases/tag/lolicode-v1.1.2) added slash commands for plans and goals and improved long task and subtask recovery.

## Earlier 4.x release notes

- Add signed whole-interface update staging, native-build compatibility checks, a Tauri asset provider and next-boot health confirmation/rollback. Settings expose checking, staging and an idle-only restart; error recovery can restore a usable interface. Native changes still require an application update. This is not included in the published RC2; actual packaged application/update acceptance remains pending.

## [4.0.21-rc.2] — candidate preparation, 2026-10-18

- Keep acknowledged remote cancellation as a cancelled native command instead of an error. Recovering automation history reattaches monitoring to an already running session without replaying it or prematurely marking it failed. Real SSH acceptance exercises clock/idle triggers, remote process cancellation, scope isolation and separate-process receipt persistence.

- Add SSH/WSL connection management and persistent remote projects in the main Agent. Route remote permissions, diffs, image results, bounded previews and workflow files through the native host; remote projects use the existing conversation instead of a separate Agent service. Real Linux SSH checks cover workflow changes, stale-save conflicts and cancellation. Actual desktop interaction, remote automation triggers and WSL acceptance remain pending.
- Prioritize due scheduled automations before idle automations, independent of creation order. Defer idle work while another run is claimed or active, including the interval before a native model flight starts.
- Share automation creation, dispatch and completion monitoring between the desktop host and isolated execution. Supplementary GLM checks exercise a real next-minute schedule and real Windows input-idle trigger, without changing stable release artifacts.

## [4.0.21-rc.1] — candidate, 2026-10-18

- Add persistent opt-in Tavern and Unreal application entries and permission-controlled Tavern management tools in the main Agent. Removal preserves domain data; full Unreal Editor functionality remains under development.
- Add signed PNG presentation packs with bounded downloads, compatible versions, atomic activation and rollback to bundled offline artwork. Renderer JavaScript updates still require an application release.
- Preserve workflow source documents when editing, detect stale saves, and keep pending editors isolated across project changes. Verify run receipts against their project scope.
- Fix Tavern completion state, bound provider responses, and avoid displaying raw provider error bodies. Serialize project-library writes.
- Stop startup when the data-path selector is invalid or unreadable instead of silently opening a blank default profile. Explicit recovery retains the original selector bytes before an atomic replacement.

This is a test candidate, not a promotion of the stable update feed. Real GLM supplemental checks cover natural memory recall across an engine restart, automatic titles, file/image tools, workflows and Tavern generation. They do not replace the designated testkey, installed upgrades, desktop interaction, or actual Unreal Editor acceptance. Stable downloads remain 4.0.20 until publication is separately verified.

## [4.0.20] — 2026-10-17

- Add an explicit close button to the Agent memory dialog, including while memory is loading or saving. Wire the controlled dialog close callback without changing memory permissions or save behavior.
- Include the 4.0.19 installer destination and offline companion fixes in a new signed Windows release; previously published artifacts remain immutable.

## [4.0.19] — 2026-10-17

- Fix the Windows install hook changing NSIS `$OUTDIR` to its temporary plugin folder. Stage the guard with an absolute destination so fresh installs, reinstalls, and upgrades deploy the executable and `agent/extensions/LICENSE` to the selected install directory.
- Embed the sidebar companion image in the frontend bundle so it displays without a separate image request, including offline desktop use.
- Add executable NSIS resource-layout regressions and an acceptance test that extracts every final installer payload file into an isolated directory, checks hashes, and runs the extracted Agent self-check. Keep process checks and existing user data handling unchanged.

The affected 4.0.18 installer was withdrawn from the default update recommendation. See the [4.0.19 delivery record](docs/guides/lolicode-4.0.19-delivery.md) for publication status and evidence.

## [4.0.18] — 2026-10-17

- Add bounded, editable local Agent memory for user preferences and project conventions, with project isolation and permission-controlled model updates. The implementation follows Hermes memory concepts without embedding its runtime.
- Add model configuration writers and read-only usage importers for WorkBuddy, DeepSeek Harness, ZCode, and MiMo Code. Preserve existing client configuration, verify owned updates, and separate local cost estimates from provider bills. Exclude DSH fork-inherited history and claim matching gateway requests once.
- Replace workflow title-based tracking with a persistent run ledger; add editable schedules, actual system-idle triggers, accurate completion/failure/cancellation, and restart recovery without replaying finished work.
- Adapt eight ZCode marketplace CLI packages as permission-controlled, on-demand skills, with source hash verification and bounded extraction. CLI binaries and accounts require setup; custom JavaScript and MCP hosts are not represented as working native integrations.
- Preserve reported session totals during pending or interrupted requests and calculate cache hits only from paired measurements. Prefer supported medium/high automatic reasoning and apply model/reasoning changes at the next request during active tasks.
- Retire inherited configuration-page navigation and obsolete setup prompts while retaining client writers, user data, migration and license records.

Windows x64 published with signed GitHub downloads and verified 4.0.16 → 4.0.18 update detection, full download and signature checks. See the [delivery record](docs/guides/lolicode-4.0.18-delivery.md) for evidence and limits. macOS/Linux packages and OS-specific idle detection still need platform acceptance.

## [4.0.16] — 2026-10-16

Published Windows x64 downloads and signed updates are available from the [LoliCode website](https://tools.treasuregrove.art/lolicode/). See the [delivery record](docs/guides/lolicode-4.0.16-delivery.md) for validation and scope.

- Refine the desktop navigation while retaining the global navigation rail and project/session sidebar. Move settings into the avatar menu and clarify the open-folder action.
- Add LoliCode website account sign-in, public profile/avatar display, refresh, and logout independently from model-provider authorization. Keep the account token in the native credential service, with explicit warnings when system persistence is unavailable.
- Replace inherited public-facing project documentation and support links with LoliCode's own introduction, downloads, community, release notes, and signed update channel.
- Keep shipped Agent functionality separate from future UE, Tavern, memory, voice, and character-interaction plans.

**4.0.16 已于 2026-10-16 发布**：改进工作台导航与头像设置菜单，接入独立的 LoliCode 网站账户，并重写项目介绍、下载、反馈及更新入口。Windows x64 安装版、便携 ZIP 与签名更新已上线；跨机和真实账户验收由用户继续进行。

## [4.0.17] — 2026-10-16

- Add image paste and document drag-and-drop to chat, with image previews and a larger image viewer.
- Bring automation, workflows, and extension discovery and installation into the LoliCode workspace.
- Keep project task lists independently expanded and let model selection change without interrupting active requests.
- Add retry for failed messages, a simplified pink-dog app icon, and the LoliCode Windows window title.

## Earlier LoliCode releases

- [4.0.15 release notes](docs/guides/lolicode-4.0.15.md) and [delivery evidence](docs/guides/lolicode-4.0.15-delivery.md): the in-process native Agent.
- [4.0.14 release notes](docs/guides/lolicode-4.0.14.md) and [delivery evidence](docs/guides/lolicode-4.0.14-delivery.md).

## Configuration foundation history

See the [GitHub README](README.md#help-sources-and-license) for the source and pinned baseline.

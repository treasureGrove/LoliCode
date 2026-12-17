import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Clipboard,
  Monitor,
  MonitorUp,
  MousePointer2,
  Plug,
  Square,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppPageHeader } from "@/app/shell/AppPageHeader";
import {
  legacyStreamQualityModes,
  newInvite,
  streamQualityMode,
  type Role,
  type StreamFormat,
  type StreamStats,
} from "./protocol";
import { AccountAssistanceRoster } from "./AccountAssistanceRoster";
import {
  canUseClipboard,
  RemoteClipboardControls,
  useRemoteClipboard,
} from "./RemoteClipboardControls";
import { RemoteMediaControls } from "./RemoteMediaControls";
import {
  assistanceAccountApi,
  type AccountAssistanceConnection,
} from "./accountApi";
import {
  RemoteAssistanceSession,
  type AssistanceConnectOptions,
  type AssistanceSnapshot,
} from "./session";
import "./remote-assistance.css";

const pointerButtons = ["left", "middle", "right"] as const;
const dragThresholdPx = 4;

interface DesktopPress {
  pointerId: number;
  clientX: number;
  clientY: number;
  point: { x: number; y: number };
  stream: MediaStream | null;
}

function CaptureFormatControls({
  snapshot,
  change,
}: {
  snapshot: AssistanceSnapshot;
  change: (format: StreamFormat) => void;
}) {
  const { t } = useTranslation("remoteAssistance");
  const options = snapshot.streamOptions;
  const current = options?.current;
  if (!current || !options) return null;
  const sizes = options.formats.reduce<StreamFormat[]>((acc, item) => {
    if (!acc.some(({ resolution }) => resolution === item.resolution)) {
      acc.push(item);
    }
    return acc;
  }, []);
  const frameRates = options.formats.filter(
    ({ resolution }) => resolution === current.resolution,
  );
  const pickFormatForResolution = (resolution: string) => {
    const candidates = options.formats.filter(
      (item) => item.resolution === resolution,
    );
    const exact = candidates.find(({ fps }) => fps === current.fps);
    if (exact) return exact;
    const atOrBelow = candidates
      .filter(({ fps }) => fps < current.fps)
      .sort((a, b) => b.fps - a.fps);
    return atOrBelow[0] ?? candidates.slice().sort((a, b) => a.fps - b.fps)[0];
  };
  const disabled =
    !snapshot.channelReady ||
    !!snapshot.formatPending ||
    !!snapshot.qualityPending;
  return (
    <>
      <label
        className="remote-desktop-quality"
        title={`${current.width} × ${current.height}`}
      >
        <span>{t("telemetry.captureResolution")}</span>
        <select
          value={current.resolution}
          disabled={disabled}
          onChange={(event) => {
            const format = pickFormatForResolution(event.target.value);
            if (format) change(format);
          }}
        >
          {sizes.map(({ resolution }) => (
            <option key={resolution} value={resolution}>
              {resolution === "original"
                ? t("telemetry.captureOriginal")
                : resolution}
            </option>
          ))}
        </select>
      </label>
      <label className="remote-desktop-quality">
        <span>{t("telemetry.captureFps")}</span>
        <select
          value={current.fps}
          disabled={disabled}
          onChange={(event) => {
            const format = frameRates.find(
              ({ fps }) => fps === Number(event.target.value),
            );
            if (format) change(format);
          }}
        >
          {frameRates.map(({ fps }) => (
            <option key={fps} value={fps}>
              {fps} fps
            </option>
          ))}
        </select>
      </label>
      {(snapshot.formatPending || snapshot.formatRejected) && (
        <p role="status" className="text-caption text-fg-2">
          {t(
            snapshot.formatPending
              ? "telemetry.captureApplying"
              : "telemetry.captureRejected",
          )}
        </p>
      )}
    </>
  );
}

function screenPoint(
  video: HTMLVideoElement,
  clientX: number,
  clientY: number,
) {
  if (!video.videoWidth || !video.videoHeight) return;
  const rect = video.getBoundingClientRect();
  const scale = Math.min(
    rect.width / video.videoWidth,
    rect.height / video.videoHeight,
  );
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  if (!width || !height) return;
  const x = (clientX - rect.left - (rect.width - width) / 2) / width;
  const y = (clientY - rect.top - (rect.height - height) / 2) / height;
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y };
}

export function RemoteAssistancePanel() {
  const { t } = useTranslation("remoteAssistance");
  const [mode, setMode] = useState<"account" | "invite">(() =>
    isTauri() ? "account" : "invite",
  );
  const [role, setRole] = useState<Role>("host");
  const [server, setServer] = useState("");
  const [token, setToken] = useState("");
  const [invite, setInvite] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [navigationHost, setNavigationHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [directoryVersion, setDirectoryVersion] = useState(0);
  const [peerName, setPeerName] = useState<string>();
  const [snapshot, setSnapshot] = useState<AssistanceSnapshot | null>(null);
  const session = useRef<RemoteAssistanceSession>();
  const clipboard = useRemoteClipboard(session);
  const { reset: resetClipboard } = clipboard;
  const accountRequest = useRef<string>();
  const video = useRef<HTMLVideoElement>(null);
  const press = useRef<DesktopPress>();
  const inviteField = useRef<HTMLInputElement>(null);
  const active = snapshot && snapshot.phase !== "ended";
  const screen = snapshot?.stream;
  const accountViewer = Boolean(accountRequest.current);

  const cancelPress = useCallback(() => {
    press.current = undefined;
  }, []);

  useEffect(() => {
    if (video.current) video.current.srcObject = screen ?? null;
  }, [screen]);

  const finishAccountRequest = useCallback(() => {
    const requestId = accountRequest.current;
    accountRequest.current = undefined;
    if (requestId)
      void assistanceAccountApi.finish(requestId).catch(() => undefined);
  }, []);

  useEffect(() => {
    const end = () => session.current?.end();
    const unlisten = isTauri()
      ? [
          listen("remote-assistance-window-closing", end).catch(
            () => undefined,
          ),
          listen("remote-assistance-account-changed", () => {
            if (accountRequest.current) end();
          }).catch(() => undefined),
        ]
      : [];
    window.addEventListener("pagehide", end);
    window.addEventListener("blur", cancelPress);
    return () => {
      for (const pending of unlisten) void pending.then((stop) => stop?.());
      window.removeEventListener("pagehide", end);
      window.removeEventListener("blur", cancelPress);
      const current = session.current;
      session.current = undefined;
      current?.end();
      finishAccountRequest();
    };
  }, [finishAccountRequest, cancelPress]);

  const controlling = snapshot?.control;
  useEffect(() => {
    const player = video.current;
    if (!player || !screen || !controlling) return;
    let lastWheel = 0;
    const scroll = (event: WheelEvent) => {
      if (document.activeElement !== player || !event.deltaY || event.ctrlKey)
        return;
      const point = screenPoint(player, event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      if (press.current) return;
      const now = performance.now();
      if (now - lastWheel < 60) return;
      lastWheel = now;
      session.current?.sendInput({
        type: "wheel",
        ...point,
        steps: -Math.sign(event.deltaY),
      });
    };
    player.addEventListener("wheel", scroll, { passive: false });
    return () => player.removeEventListener("wheel", scroll);
  }, [screen, controlling]);

  const startSession = useCallback(
    (role: Role, options: AssistanceConnectOptions) => {
      setCopied(false);
      if (!window.isSecureContext || typeof RTCPeerConnection === "undefined") {
        setSnapshot({
          role,
          phase: "ended",
          path: null,
          stream: null,
          expiresAt: null,
          turn: false,
          canControl: false,
          control: false,
          clipboardAvailable: false,
          extendedInput: false,
          channelReady: false,
          controlRequested: false,
          qualityMode: null,
          qualityPending: null,
          qualityRejected: false,
          stats: null,
          error: "unsupported",
        });
        finishAccountRequest();
        return;
      }
      const next = new RemoteAssistanceSession(role, {
        update(value) {
          if (session.current !== next) return;
          if (!canUseClipboard(value)) resetClipboard();
          if (
            value.phase !== "connected" ||
            !value.control ||
            !value.channelReady ||
            !value.extendedInput ||
            value.stream !== press.current?.stream
          )
            cancelPress();
          setSnapshot(value);
          if (value.phase === "approval" || value.phase === "ended")
            setInvite("");
          if (value.phase === "ended") {
            session.current = undefined;
            finishAccountRequest();
          }
        },
      });
      session.current = next;
      setToken("");
      setBusy(false);
      void next.connect(options);
    },
    [finishAccountRequest, resetClipboard, cancelPress],
  );

  const connectAccount = useCallback(
    (
      requestId: string,
      connection: AccountAssistanceConnection,
      peerName?: string,
    ) => {
      if (session.current || connection.role !== "viewer") return;
      accountRequest.current = requestId;
      setPeerName(peerName);
      startSession("viewer", connection);
    },
    [startSession],
  );

  function connectInvite() {
    setPeerName(undefined);
    const code = role === "host" ? newInvite() : invite;
    if (role === "host") setInvite(code);
    startSession(role, { server, invite: code, accessToken: token });
  }

  async function localAction(action: () => Promise<void> | undefined) {
    setBusy(true);
    const current = session.current;
    try {
      await action();
    } finally {
      if (session.current === current) setBusy(false);
    }
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(invite);
      setCopied(true);
    } catch {
      inviteField.current?.focus();
      inviteField.current?.select();
    }
  }

  function statValue(key: keyof StreamStats) {
    const value = snapshot?.stats?.[key];
    if (value == null) return "—";
    if (key === "lossPermille") return `${value / 10} %`;
    if (key === "bitrateKbps") return `${value} kbps`;
    if (key === "fps") return `${value} fps`;
    return `${value} ms`;
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        icon={<Monitor aria-hidden="true" />}
        title={t("workspace.title")}
      />
      <div id="main-content" className="remote-desktop-content">
        <div className="remote-desktop-workspace">
          <aside
            className="remote-desktop-card remote-desktop-navigation"
            aria-label={t("workspace.connectionMethod")}
          >
            <div
              className="remote-desktop-mode"
              role="group"
              aria-label={t("workspace.connectionMethod")}
            >
              {isTauri() && (
                <Button
                  variant={mode === "account" ? "solid" : "neutral"}
                  aria-pressed={mode === "account"}
                  disabled={!!active && mode !== "account"}
                  onClick={() => {
                    if (!active) {
                      setMode("account");
                      setDirectoryVersion((version) => version + 1);
                      setSnapshot(null);
                    }
                  }}
                >
                  <Monitor aria-hidden="true" className="size-4" />{" "}
                  {t("workspace.allDevices")}
                </Button>
              )}
              <Button
                variant={mode === "invite" ? "solid" : "neutral"}
                aria-pressed={mode === "invite"}
                disabled={!!active && mode !== "invite"}
                onClick={() => {
                  if (!active) {
                    setMode("invite");
                    setSnapshot(null);
                  }
                }}
              >
                <Plug aria-hidden="true" className="size-4" />{" "}
                {t("workspace.inviteMode")}
              </Button>
            </div>
            {mode === "account" && (
              <div
                ref={setNavigationHost}
                className="remote-desktop-device-rail"
              />
            )}
          </aside>

          <div className="remote-desktop-main">
            {mode === "account" && (
              <section
                hidden={!!active}
                className="remote-desktop-card"
                aria-label={t("workspace.allDevices")}
              >
                <div className="remote-desktop-card-header">
                  <div>
                    <h2>{t("workspace.allDevices")}</h2>
                    <p>{t("workspace.directoryHelp")}</p>
                  </div>
                </div>
                <div className="remote-desktop-connection-content">
                  <AccountAssistanceRoster
                    onConnect={connectAccount}
                    locked={!!active}
                    navigationHost={navigationHost}
                    directoryVersion={directoryVersion}
                  />
                </div>
              </section>
            )}
            {mode === "invite" && !active && (
              <section
                className="remote-desktop-card"
                aria-label={t("workspace.inviteMode")}
              >
                <div className="remote-desktop-card-header">
                  <div>
                    <h2>{t("workspace.inviteMode")}</h2>
                    <p>{t("workspace.inviteSetupHelp")}</p>
                  </div>
                </div>
                <div className="remote-desktop-connection-content remote-desktop-invite">
                  <div className="space-y-4">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        aria-pressed={role === "host"}
                        variant={role === "host" ? "solid" : "neutral"}
                        onClick={() => {
                          setRole("host");
                          setInvite("");
                          setSnapshot(null);
                        }}
                      >
                        <MonitorUp aria-hidden="true" className="size-4" />{" "}
                        {t("host")}
                      </Button>
                      <Button
                        aria-pressed={role === "viewer"}
                        variant={role === "viewer" ? "solid" : "neutral"}
                        onClick={() => {
                          setRole("viewer");
                          setInvite("");
                          setSnapshot(null);
                        }}
                      >
                        <Plug aria-hidden="true" className="size-4" />{" "}
                        {t("viewer")}
                      </Button>
                    </div>
                    <label className="block space-y-1">
                      <span>{t("server")}</span>
                      <Input
                        placeholder="wss://assist.example.com/signal"
                        value={server}
                        onChange={(event) => setServer(event.target.value)}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span>
                        {t(role === "host" ? "accessToken" : "invite")}
                      </span>
                      {role === "host" ? (
                        <Input
                          type="password"
                          value={token}
                          onChange={(event) => setToken(event.target.value)}
                        />
                      ) : (
                        <Input
                          value={invite}
                          onChange={(event) => setInvite(event.target.value)}
                          placeholder="lcra1.…"
                        />
                      )}
                    </label>
                    <Button
                      onClick={connectInvite}
                      disabled={
                        !server.trim() || (role === "viewer" && !invite.trim())
                      }
                    >
                      {t(role === "host" ? "create" : "join")}
                    </Button>
                  </div>
                </div>
              </section>
            )}
            {active && (
              <section
                className="remote-desktop-card remote-desktop-session"
                aria-label={t("workspace.session")}
              >
                <div className="remote-desktop-card-header">
                  <div className="min-w-0" aria-live="polite">
                    <h2>{t("workspace.session")}</h2>
                    {active && (
                      <p>
                        {snapshot.phase === "connected"
                          ? `${t(`path.${snapshot.path ?? "pending"}`)} · ${t(snapshot.control ? "controlling" : accountViewer ? "account.startingControl" : "viewOnly")}`
                          : t(
                              accountViewer &&
                                snapshot.phase === "waitingApproval"
                                ? "phase.connecting"
                                : `phase.${snapshot.phase}`,
                            )}
                      </p>
                    )}
                  </div>
                  {active && (
                    <Button
                      variant="destructive"
                      onClick={() => session.current?.end()}
                    >
                      <Square aria-hidden="true" className="size-3" />{" "}
                      {t("end")}
                    </Button>
                  )}
                </div>

                {active && snapshot.phase === "connected" && (
                  <div
                    className="remote-desktop-live"
                    role="group"
                    aria-label={t("telemetry.toolbar")}
                  >
                    <div className="remote-desktop-actions">
                      <div className="remote-desktop-input-actions">
                        {canUseClipboard(snapshot) && (
                          <RemoteClipboardControls {...clipboard} />
                        )}
                        <RemoteMediaControls
                          session={session}
                          snapshot={snapshot}
                        />
                        {snapshot.role === "host" && (
                          <>
                            {snapshot.controlRequested && (
                              <p
                                role="status"
                                className="text-caption text-fg-1"
                              >
                                {peerName
                                  ? t("telemetry.requestFrom", {
                                      name: peerName,
                                    })
                                  : t("telemetry.incomingRequest")}
                              </p>
                            )}
                            {snapshot.control ? (
                              <Button
                                variant="neutral"
                                onClick={() => session.current?.stopControl()}
                              >
                                {t("revokeControl")}
                              </Button>
                            ) : (
                              <Button
                                disabled={busy || !snapshot.canControl}
                                onClick={() =>
                                  void localAction(() =>
                                    session.current?.allowControl(),
                                  )
                                }
                              >
                                <MousePointer2
                                  aria-hidden="true"
                                  className="size-4"
                                />{" "}
                                {t("allowControl")}
                              </Button>
                            )}
                            {snapshot.controlRequested && (
                              <Button
                                variant="neutral"
                                disabled={busy}
                                onClick={() =>
                                  session.current?.declineControlRequest()
                                }
                              >
                                {t("account.decline")}
                              </Button>
                            )}
                          </>
                        )}
                        {snapshot.role === "viewer" &&
                          !accountViewer &&
                          !snapshot.control && (
                            <Button
                              variant="neutral"
                              disabled={
                                !snapshot.channelReady ||
                                snapshot.controlRequested
                              }
                              onClick={() => session.current?.requestControl()}
                            >
                              <MousePointer2
                                aria-hidden="true"
                                className="size-4"
                              />
                              {t(
                                snapshot.controlRequested
                                  ? "telemetry.requestWaiting"
                                  : "telemetry.requestControl",
                              )}
                            </Button>
                          )}
                      </div>
                      <label
                        className="remote-desktop-quality"
                        title={t("telemetry.qualityHelp")}
                      >
                        <span>{t("telemetry.quality")}</span>
                        <select
                          value={snapshot.qualityMode ?? ""}
                          disabled={
                            !snapshot.channelReady ||
                            !snapshot.qualityMode ||
                            !!snapshot.qualityPending ||
                            !!snapshot.formatPending
                          }
                          onChange={(event) => {
                            const parsed = streamQualityMode.safeParse(
                              event.target.value,
                            );
                            if (parsed.success)
                              void session.current?.changeQuality(parsed.data);
                          }}
                        >
                          {!snapshot.qualityMode && (
                            <option value="">
                              {t("telemetry.qualityUnknown")}
                            </option>
                          )}
                          {(
                            snapshot.streamOptions?.bitrates ??
                            legacyStreamQualityModes
                          ).map((mode) => (
                            <option key={mode} value={mode}>
                              {mode === "auto"
                                ? t("telemetry.auto")
                                : t("telemetry.cap", {
                                    amount: mode.slice(0, -1),
                                  })}
                            </option>
                          ))}
                        </select>
                      </label>
                      {(snapshot.qualityPending ||
                        snapshot.qualityRejected) && (
                        <p role="status" className="text-caption text-fg-2">
                          {t(
                            snapshot.qualityPending
                              ? "telemetry.applying"
                              : "telemetry.qualityRejected",
                          )}
                        </p>
                      )}
                      <CaptureFormatControls
                        snapshot={snapshot}
                        change={(format) =>
                          void session.current?.changeFormat(format)
                        }
                      />
                    </div>
                    <dl
                      className="remote-desktop-network"
                      aria-label={t("telemetry.network")}
                    >
                      {(
                        [
                          "rttMs",
                          "bitrateKbps",
                          "lossPermille",
                          "jitterMs",
                          "fps",
                        ] as const
                      ).map((metric) => (
                        <div
                          key={metric}
                          title={
                            metric === "rttMs"
                              ? t("telemetry.rttHelp")
                              : undefined
                          }
                        >
                          <dt>{t(`telemetry.${metric}`)}</dt>
                          <dd>{statValue(metric)}</dd>
                        </div>
                      ))}
                      {snapshot.encoder && (
                        <div title={snapshot.encoder.implementation}>
                          <dt>{t("media.encoder")}</dt>
                          <dd>
                            {snapshot.encoder.codec}
                            {snapshot.encoder.efficient === true
                              ? " · " + t("media.efficient")
                              : ""}
                            {snapshot.encoder.msPerFrame !== undefined
                              ? " · " + snapshot.encoder.msPerFrame + " ms"
                              : ""}
                          </dd>
                        </div>
                      )}
                    </dl>
                  </div>
                )}

                <div className="remote-desktop-screen">
                  {screen && active ? (
                    <video
                      ref={video}
                      autoPlay
                      muted={
                        snapshot.role !== "viewer" || snapshot.audio !== "on"
                      }
                      playsInline
                      draggable={false}
                      aria-label={t("stream")}
                      tabIndex={snapshot.control ? 0 : undefined}
                      className="remote-desktop-video focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      onPointerMove={(event) => {
                        if (
                          !snapshot.control ||
                          press.current ||
                          event.pointerType !== "mouse" ||
                          document.activeElement !== event.currentTarget
                        )
                          return;
                        const point = screenPoint(
                          event.currentTarget,
                          event.clientX,
                          event.clientY,
                        );
                        if (point)
                          session.current?.sendInput({
                            type: "move",
                            ...point,
                          });
                      }}
                      onPointerDown={(event) => {
                        if (!snapshot.control || event.pointerType !== "mouse")
                          return;
                        cancelPress();
                        const point = screenPoint(
                          event.currentTarget,
                          event.clientX,
                          event.clientY,
                        );
                        const button = pointerButtons[event.button];
                        if (!point || !button) return;
                        event.preventDefault();
                        event.currentTarget.focus({ preventScroll: true });
                        // The host applies a complete drag in one batch. Older
                        // peers still expect a click on pointer-down.
                        if (button === "left" && snapshot.extendedInput) {
                          event.currentTarget.setPointerCapture(
                            event.pointerId,
                          );
                          press.current = {
                            pointerId: event.pointerId,
                            clientX: event.clientX,
                            clientY: event.clientY,
                            point,
                            stream: screen,
                          };
                          return;
                        }
                        session.current?.sendInput({
                          type: "click",
                          ...point,
                          button,
                        });
                      }}
                      onPointerUp={(event) => {
                        const start = press.current;
                        if (!start || event.pointerId !== start.pointerId)
                          return;
                        cancelPress();
                        if (
                          event.button !== 0 ||
                          !snapshot.control ||
                          !snapshot.extendedInput ||
                          document.activeElement !== event.currentTarget
                        )
                          return;
                        const origin = screenPoint(
                          event.currentTarget,
                          start.clientX,
                          start.clientY,
                        );
                        if (
                          origin?.x !== start.point.x ||
                          origin.y !== start.point.y
                        )
                          return;
                        const end = screenPoint(
                          event.currentTarget,
                          event.clientX,
                          event.clientY,
                        );
                        if (!end) return;
                        const distance = Math.hypot(
                          event.clientX - start.clientX,
                          event.clientY - start.clientY,
                        );
                        session.current?.sendInput(
                          distance < dragThresholdPx
                            ? { type: "click", ...start.point, button: "left" }
                            : {
                                type: "drag",
                                ...start.point,
                                toX: end.x,
                                toY: end.y,
                              },
                        );
                      }}
                      onPointerCancel={cancelPress}
                      onLostPointerCapture={cancelPress}
                      onBlur={cancelPress}
                      onResize={cancelPress}
                      onContextMenu={(event) => {
                        if (snapshot.control) event.preventDefault();
                      }}
                      onKeyDown={(event) => {
                        if (
                          canUseClipboard(snapshot) &&
                          clipboard.shortcut(event)
                        )
                          return;
                        if (
                          !snapshot.control ||
                          event.ctrlKey ||
                          event.altKey ||
                          event.metaKey ||
                          event.nativeEvent.isComposing ||
                          event.repeat
                        )
                          return;
                        if (event.code === "Escape" || event.code === "Tab") {
                          if (event.code === "Escape")
                            event.currentTarget.blur();
                          return;
                        }
                        event.preventDefault();
                        event.stopPropagation();
                        session.current?.sendInput({
                          type: "key",
                          code: event.code,
                          shift: event.shiftKey,
                        });
                      }}
                    />
                  ) : (
                    <div className="remote-desktop-placeholder">
                      <div className="remote-desktop-monitor-icon">
                        <Monitor aria-hidden="true" />
                      </div>
                      <p>
                        {t(
                          snapshot.role === "host"
                            ? snapshot.phase === "connected"
                              ? "workspace.sharing"
                              : "workspace.sharePreview"
                            : "workspace.waitingVideo",
                        )}
                      </p>
                    </div>
                  )}
                </div>

                {active && (
                  <div className="remote-desktop-controls">
                    {snapshot.role === "host" &&
                      snapshot.phase === "waiting" &&
                      invite && (
                        <div className="space-y-2">
                          <label htmlFor="remote-assistance-invite">
                            {t("invite")}
                          </label>
                          <div className="flex items-center gap-2">
                            <Input
                              id="remote-assistance-invite"
                              ref={inviteField}
                              className="font-mono"
                              value={invite}
                              readOnly
                              onFocus={(event) => event.target.select()}
                            />
                            <Button
                              variant="neutral"
                              onClick={() => void copyInvite()}
                            >
                              <Clipboard
                                aria-hidden="true"
                                className="size-4"
                              />{" "}
                              {t(copied ? "copied" : "copy")}
                            </Button>
                          </div>
                          <div className="text-caption text-fg-2">
                            {t("inviteHelp")}
                          </div>
                        </div>
                      )}
                    {snapshot.phase === "approval" && (
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void localAction(() => session.current?.startShare())
                        }
                      >
                        <MonitorUp aria-hidden="true" className="size-4" />{" "}
                        {t("chooseScreen")}
                      </Button>
                    )}
                    {snapshot.role === "host" &&
                      snapshot.phase === "connected" && (
                        <span className="text-caption text-fg-2">
                          {t(snapshot.control ? "hotkey" : "controlHelp")}
                        </span>
                      )}
                    {snapshot.role === "viewer" && snapshot.control && (
                      <p className="text-caption text-fg-2">
                        {t(
                          snapshot.extendedInput
                            ? "viewerDragHelp"
                            : "viewerControlHelp",
                        )}
                      </p>
                    )}
                    {!snapshot.turn && snapshot.phase !== "connecting" && (
                      <p className="text-caption text-fg-2">
                        {t("directOnly")}
                      </p>
                    )}
                  </div>
                )}
                {snapshot?.error && (
                  <p role="alert" className="remote-desktop-error">
                    {t(`error.${snapshot.error}`)}
                  </p>
                )}
              </section>
            )}
            {!active && snapshot?.error && (
              <p role="alert" className="remote-desktop-error">
                {t(`error.${snapshot.error}`)}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

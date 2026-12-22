import { emitTo, listen } from "@tauri-apps/api/event";
import { ArrowLeft, Monitor, Smartphone } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useLolicodeAccount } from "@/hooks/useLolicodeAccount";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import {
  assistanceAccountApi,
  type AccountAssistanceConnection,
  type AssistanceDevice,
  type AssistanceDirectory,
  type AssistanceRequest,
  type UnattendedAssistanceSetting,
} from "./accountApi";
import {
  assistanceHostStatus,
  assistanceHostSync,
  assistanceHostWindow,
  type AssistanceHostStatus,
} from "./hostEvents";

const POLL_INTERVAL = 5_000;

function usesAccountLoginSetting(setting?: UnattendedAssistanceSetting) {
  return (
    setting?.accountLoginConfigured === true ||
    (setting?.accountLoginAvailable === true &&
      !setting.requiresDeviceAuthorization)
  );
}

function AccountControlSetting({
  setting,
  busy,
  error,
  onChange,
  onEnableAccountLogin,
}: {
  setting?: UnattendedAssistanceSetting;
  busy: boolean;
  error?: string;
  onChange: (enabled: boolean) => void;
  onEnableAccountLogin: () => void;
}) {
  const { t } = useTranslation("remoteAssistance");
  const id = useId();
  if (!setting)
    return error ? (
      <p role="alert" className="text-caption text-danger">
        {t(error)}
      </p>
    ) : null;
  const accountLogin = usesAccountLoginSetting(setting);
  const authorizedDeviceIds = setting.authorizedDeviceIds?.length
    ? setting.authorizedDeviceIds
    : setting.authorizedDeviceId
      ? [setting.authorizedDeviceId]
      : [];
  const unavailable = accountLogin
    ? !setting.accountLoginAvailable
    : !setting.available;
  const needsAuthorization =
    !accountLogin &&
    setting.available &&
    setting.enabled &&
    setting.requiresDeviceAuthorization === true &&
    authorizedDeviceIds.length === 0;
  return (
    <div className="flex items-start justify-between gap-4 rounded-panel border border-border p-3">
      <div className="min-w-0 space-y-1">
        <label className="font-medium" htmlFor={id}>
          {t("account.unattended")}
        </label>
        <p id={`${id}-help`} className="text-caption text-fg-2">
          {t(
            accountLogin
              ? "account.accountLoginHelp"
              : setting.requiresDeviceAuthorization
                ? "account.unattendedAuthorizedHelp"
                : "account.unattendedHelp",
          )}
        </p>
        {unavailable && (
          <p id={`${id}-availability`} className="text-caption text-fg-2">
            {t(
              accountLogin
                ? "account.accountLoginUnavailable"
                : "account.unattendedPrivileges",
            )}
          </p>
        )}
        {needsAuthorization && (
          <p id={`${id}-availability`} className="text-caption text-fg-2">
            {t("account.unattendedAuthorizeFirst")}
          </p>
        )}
        {error && (
          <p role="alert" className="text-caption text-danger">
            {t(error)}
          </p>
        )}
        {setting.accountLoginAvailable && !accountLogin && (
          <Button
            variant="neutral"
            disabled={busy}
            onClick={onEnableAccountLogin}
          >
            {t("account.enableAccountLogin")}
          </Button>
        )}
      </div>
      <Switch
        id={id}
        aria-describedby={
          unavailable || needsAuthorization
            ? `${id}-help ${id}-availability`
            : `${id}-help`
        }
        checked={
          setting.enabled &&
          (!accountLogin || setting.accountLoginEnabled === true)
        }
        disabled={busy}
        onCheckedChange={onChange}
      />
    </div>
  );
}

interface RosterProps {
  locked?: boolean;
  navigationHost?: HTMLElement | null;
  directoryVersion?: number;
  onConnect: (
    requestId: string,
    connection: AccountAssistanceConnection,
    peerName?: string,
  ) => void;
}

export function AccountAssistanceRoster({
  onConnect,
  locked,
  navigationHost,
  directoryVersion,
}: RosterProps) {
  const { t } = useTranslation("remoteAssistance");
  const { account, isLoading } = useLolicodeAccount();
  if (isLoading || !account)
    return (
      <p className="text-caption text-fg-2">
        {t(isLoading ? "account.loading" : "account.signIn")}
      </p>
    );
  return (
    <SignedInRoster
      key={account.id}
      name={account.displayName || account.username}
      onConnect={onConnect}
      locked={locked}
      navigationHost={navigationHost}
      directoryVersion={directoryVersion}
    />
  );
}

function SignedInRoster({
  name,
  onConnect,
  locked,
  navigationHost,
  directoryVersion,
}: RosterProps & { name: string }) {
  const { t } = useTranslation("remoteAssistance");
  const [directory, setDirectory] = useState<AssistanceDirectory | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [accountVersion, setAccountVersion] = useState(0);
  const [focusedDevice, setFocusedDevice] = useState<string>();
  const [setting, setSetting] = useState<UnattendedAssistanceSetting>();
  const [settingBusy, setSettingBusy] = useState(false);
  const [settingError, setSettingError] = useState<string>();
  const [hostActive, setHostActive] = useState(false);
  const windows = /Windows/i.test(navigator.userAgent);
  const detail = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const queue = useRef(Promise.resolve());
  const accepted = useRef<string | null>(null);
  const locallyRequested = useRef<string | null>(null);
  const refreshRoster = useRef<() => void>();
  const settingScope = useRef(0);
  const settingRevision = useRef(0);
  const settingMutation = useRef(false);
  useEffect(() => setFocusedDevice(undefined), [directoryVersion]);
  useEffect(() => {
    if (focusedDevice && !locked)
      detail.current?.focus({ preventScroll: true });
  }, [focusedDevice, locked]);

  function record(
    { connection, ...request }: AssistanceRequest,
    localDeviceId: string,
  ) {
    if (request.viewer.deviceId !== localDeviceId) return;
    if (
      request.status === "approved" &&
      connection?.role === "viewer" &&
      locallyRequested.current === request.requestId &&
      accepted.current !== request.requestId &&
      !locked
    ) {
      accepted.current = request.requestId;
      onConnect(request.requestId, connection, request.host.deviceName);
    }
    return request;
  }
  const recordLatest = useRef(record);
  recordLatest.current = record;

  useTauriEvent("remote-assistance-window-closing", () => {
    generation.current += 1;
  });
  useTauriEvent("remote-assistance-incoming-changed", () =>
    refreshRoster.current?.(),
  );
  useTauriEvent<UnattendedAssistanceSetting>(
    "remote-assistance-unattended-changed",
    (value) => {
      if (
        !windows ||
        typeof value?.enabled !== "boolean" ||
        typeof value.available !== "boolean"
      )
        return;
      settingRevision.current += 1;
      setSetting(value);
    },
  );
  useTauriEvent("remote-assistance-account-changed", () => {
    generation.current += 1;
    settingScope.current += 1;
    settingRevision.current += 1;
    settingMutation.current = false;
    setDirectory(null);
    setBusy(false);
    setFailure(null);
    setSetting(undefined);
    setSettingBusy(false);
    setSettingError(undefined);
    setHostActive(false);
    setAccountVersion((version) => version + 1);
  });

  useEffect(() => {
    if (!windows) return;
    const revision = ++settingRevision.current;
    void assistanceAccountApi
      .unattended()
      .then((value) => {
        if (settingRevision.current === revision) setSetting(value);
      })
      .catch(() => {
        if (settingRevision.current === revision)
          setSettingError("account.unattendedSettingError");
      });
    return () => {
      settingScope.current += 1;
      settingRevision.current += 1;
    };
  }, [accountVersion, windows]);

  useEffect(() => {
    if (!windows) return;
    let active = true;
    const subscription = listen<AssistanceHostStatus>(
      assistanceHostStatus,
      ({ payload }) => {
        if (active && typeof payload?.ready === "boolean")
          setHostActive(!!payload.session);
      },
    ).catch(() => undefined);
    void subscription.then((unsubscribe) => {
      if (active && unsubscribe)
        void emitTo(assistanceHostWindow, assistanceHostSync).catch(
          () => undefined,
        );
    });
    return () => {
      active = false;
      void subscription.then((unsubscribe) => unsubscribe?.());
    };
  }, [windows]);

  useEffect(() => {
    const epoch = ++generation.current;
    accepted.current = null;
    locallyRequested.current = null;
    let pending = false;
    let unconfigured = false;
    const refresh = () => {
      if (pending || unconfigured || generation.current !== epoch) return;
      pending = true;
      queue.current = queue.current
        .then(async () => {
          if (generation.current !== epoch) return;
          try {
            const next = await assistanceAccountApi.presence();
            if (generation.current !== epoch) return;
            setDirectory({
              ...next,
              requests: next.requests.flatMap((candidate) => {
                const request = recordLatest.current(
                  candidate,
                  next.device.deviceId,
                );
                return request ? [request] : [];
              }),
            });
            setFailure(null);
          } catch (error) {
            if (generation.current !== epoch) return;
            if (error === "remoteAssistancePending") return;
            setDirectory(null);
            unconfigured = error === "remoteAssistanceUnconfigured";
            setFailure(
              unconfigured ? "account.unconfigured" : "account.unavailable",
            );
          }
        })
        .finally(() => {
          pending = false;
        });
    };
    refreshRoster.current = refresh;
    refresh();
    const timer = window.setInterval(refresh, POLL_INTERVAL);
    return () => {
      generation.current += 1;
      clearInterval(timer);
      refreshRoster.current = undefined;
    };
  }, [accountVersion]);

  function mutate(
    action: () => Promise<AssistanceRequest | void>,
    options: { request?: boolean; removeId?: string } = {},
  ) {
    const epoch = generation.current;
    if (options.removeId === locallyRequested.current)
      locallyRequested.current = null;
    setBusy(true);
    setFailure(null);
    queue.current = queue.current.then(async () => {
      if (generation.current !== epoch) return;
      try {
        const result = await action();
        if (generation.current !== epoch) return;
        const localDeviceId = directory?.device.deviceId;
        if (
          result &&
          options.request &&
          result.viewer.deviceId === localDeviceId
        ) {
          locallyRequested.current = result.requestId;
        }
        const next =
          result && localDeviceId
            ? recordLatest.current(result, localDeviceId)
            : undefined;
        const removeId = next?.requestId ?? options.removeId;
        setDirectory(
          (current) =>
            current && {
              ...current,
              requests: [
                ...current.requests.filter(
                  (request) => request.requestId !== removeId,
                ),
                ...(next ? [next] : []),
              ],
            },
        );
      } catch (error) {
        if (generation.current === epoch)
          setFailure(
            error === "remoteAssistanceSignInAgain"
              ? "account.signInAgain"
              : "account.unavailable",
          );
      } finally {
        if (generation.current === epoch) setBusy(false);
      }
    });
  }

  async function changeSetting(
    action: () => Promise<UnattendedAssistanceSetting>,
    error: string,
  ) {
    if (settingMutation.current) return;
    const scope = settingScope.current;
    settingRevision.current += 1;
    settingMutation.current = true;
    setSettingBusy(true);
    setSettingError(undefined);
    try {
      const value = await action();
      if (settingScope.current === scope) setSetting(value);
    } catch {
      if (settingScope.current === scope) setSettingError(error);
    } finally {
      if (settingScope.current === scope) {
        settingMutation.current = false;
        setSettingBusy(false);
      }
    }
  }

  const requests = directory?.requests.filter(
    (request) => request.status !== "rejected",
  );
  const rejected = directory?.requests.find(
    (request) => request.status === "rejected",
  );
  const devices = directory?.devices.filter(
    (device) => device.deviceId !== directory.device.deviceId,
  );
  const desktopDevices = devices?.filter((device) => device.kind === "desktop");
  const controllerDevices = devices?.filter(
    (device) => device.kind === "phone",
  );
  const selected = devices?.find((device) => device.deviceId === focusedDevice);
  const actionsDisabled = busy || locked;
  const authorizedDeviceIds = setting?.authorizedDeviceIds?.length
    ? setting.authorizedDeviceIds
    : setting?.authorizedDeviceId
      ? [setting.authorizedDeviceId]
      : [];

  const revokeDevice = (deviceId?: string) =>
    void changeSetting(
      () => assistanceAccountApi.revokeElevatedDevice(deviceId),
      "account.deviceAuthorizationError",
    );

  function deviceAuthorization(device: AssistanceDevice) {
    if (setting?.accountLoginConfigured) return null;
    if (authorizedDeviceIds.includes(device.deviceId)) {
      return (
        <Button
          variant="neutral"
          disabled={settingBusy}
          onClick={() => revokeDevice(device.deviceId)}
        >
          {t("account.revokeDeviceAuthorization")}
        </Button>
      );
    }
    if (
      !setting?.requiresDeviceAuthorization ||
      !setting.enabled ||
      !device.online ||
      locked ||
      hostActive
    )
      return null;
    return (
      <Button
        variant="neutral"
        disabled={settingBusy || busy}
        onClick={() =>
          void changeSetting(
            () => assistanceAccountApi.authorizeElevatedDevice(device.deviceId),
            "account.deviceAuthorizationError",
          )
        }
      >
        {t("account.authorizeDevice")}
      </Button>
    );
  }
  const identity = (
    <div className="remote-device-identity">
      <h3>{t("workspace.thisDevice")}</h3>
      <p className="truncate font-medium" title={name}>
        {name}
      </p>
      {directory && (
        <p
          className="truncate text-caption text-fg-2"
          title={directory.device.deviceName}
        >
          {t("account.localDevice", { name: directory.device.deviceName })}
          {" · "}
          {t(
            directory.device.online
              ? "account.available"
              : "account.unreachable",
          )}
        </p>
      )}
    </div>
  );

  function focusDevice(deviceId: string) {
    if (!locked) setFocusedDevice(deviceId);
  }

  return (
    <div className="space-y-4">
      {navigationHost
        ? createPortal(
            <>
              {identity}
              {!!devices?.length && (
                <section
                  className="remote-device-shortcuts"
                  aria-label={t("workspace.deviceShortcuts")}
                >
                  <h3>{t("workspace.deviceShortcuts")}</h3>
                  <ul>
                    {devices.map((device) => {
                      const Icon =
                        device.kind === "phone" ? Smartphone : Monitor;
                      return (
                        <li key={device.deviceId}>
                          <button
                            type="button"
                            disabled={locked}
                            title={device.deviceName}
                            aria-pressed={focusedDevice === device.deviceId}
                            onClick={() => focusDevice(device.deviceId)}
                          >
                            <Icon aria-hidden="true" />
                            <span className="truncate">
                              {device.deviceName}
                            </span>
                            <span
                              className="remote-device-status-dot"
                              data-online={device.online}
                              aria-label={t(
                                device.online
                                  ? "account.available"
                                  : "account.unreachable",
                              )}
                            />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </>,
            navigationHost,
          )
        : identity}
      {windows && (
        <AccountControlSetting
          setting={setting}
          busy={settingBusy}
          error={settingError}
          onChange={(enabled) =>
            void changeSetting(
              () =>
                usesAccountLoginSetting(setting)
                  ? assistanceAccountApi.setAccountLogin(enabled)
                  : assistanceAccountApi.setUnattended(enabled),
              "account.unattendedSettingError",
            )
          }
          onEnableAccountLogin={() =>
            void changeSetting(
              () => assistanceAccountApi.setAccountLogin(true),
              "account.unattendedSettingError",
            )
          }
        />
      )}
      {!setting?.accountLoginConfigured &&
        devices &&
        authorizedDeviceIds
          .filter((id) => !devices.some(({ deviceId }) => deviceId === id))
          .map((missingId) => (
            <div
              key={missingId}
              className="flex items-center justify-between gap-3 rounded-panel border border-border p-3"
            >
              <p className="text-caption text-fg-2">
                {t("account.authorizedDeviceMissing")}
              </p>
              <Button
                variant="neutral"
                disabled={settingBusy}
                onClick={() => revokeDevice(missingId)}
              >
                {t("account.revokeDeviceAuthorization")}
              </Button>
            </div>
          ))}
      {!failure && !directory && (
        <p role="status" className="text-caption text-fg-2">
          {t("account.loadingDevices")}
        </p>
      )}
      {failure && (
        <p role="alert" className="text-caption text-danger">
          {t(failure)}
        </p>
      )}
      {requests?.map(({ requestId, host }) => (
        <div
          key={requestId}
          className="flex flex-wrap items-center gap-2 rounded-panel border border-border p-3"
        >
          <p className="min-w-0 flex-1 break-words" role="status">
            {t("account.outgoing", { name: host.deviceName })}
          </p>
          <Button
            disabled={actionsDisabled}
            variant="neutral"
            onClick={() =>
              mutate(() => assistanceAccountApi.finish(requestId), {
                removeId: requestId,
              })
            }
          >
            {t("account.cancel")}
          </Button>
        </div>
      ))}
      {rejected && (
        <p role="status" className="text-caption text-fg-2">
          {t("account.directUnavailable", { name: rejected.host.deviceName })}
        </p>
      )}
      {selected ? (
        <section
          ref={detail}
          tabIndex={-1}
          className="remote-device-detail"
          aria-label={selected.deviceName}
        >
          <Button variant="neutral" onClick={() => setFocusedDevice(undefined)}>
            <ArrowLeft aria-hidden="true" className="size-4" />{" "}
            {t("workspace.allDevices")}
          </Button>
          <div className="remote-device-detail-summary">
            {selected.kind === "phone" ? (
              <Smartphone aria-hidden="true" />
            ) : (
              <Monitor aria-hidden="true" />
            )}
            <h3>{selected.deviceName}</h3>
            <p>
              <span
                className="remote-device-status-dot"
                data-online={selected.online}
                aria-hidden="true"
              />
              {t(selected.online ? "account.available" : "account.unreachable")}
              {selected.kind === "phone" && <> · {t("account.controller")}</>}
              {authorizedDeviceIds.includes(selected.deviceId) && (
                <> · {t("account.deviceAuthorized")}</>
              )}
            </p>
            {deviceAuthorization(selected)}
            {selected.kind === "desktop" && (
              <Button
                disabled={
                  !selected.online || !!requests?.length || actionsDisabled
                }
                onClick={() =>
                  mutate(
                    () => assistanceAccountApi.request(selected.deviceId),
                    { request: true },
                  )
                }
              >
                {t("account.connect")}
              </Button>
            )}
          </div>
        </section>
      ) : (
        devices &&
        (devices.length ? (
          [
            { label: "workspace.computers", devices: desktopDevices },
            { label: "workspace.controllers", devices: controllerDevices },
          ].map(({ label, devices }) =>
            devices?.length ? (
              <section
                className="remote-device-group"
                key={label}
                aria-label={t(label)}
              >
                <h3>{t(label)}</h3>
                <ul>
                  {devices.map((device) => {
                    const controller = device.kind === "phone";
                    const Icon = controller ? Smartphone : Monitor;
                    return (
                      <li key={device.deviceId} className="remote-device-row">
                        <Icon
                          className="remote-device-row-icon"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">
                            {device.deviceName}
                          </p>
                          <p className="text-caption text-fg-2">
                            <span
                              className="remote-device-status-dot"
                              data-online={device.online}
                              aria-hidden="true"
                            />
                            {t(
                              device.online
                                ? "account.available"
                                : "account.unreachable",
                            )}
                            {controller && <> · {t("account.controller")}</>}
                            {authorizedDeviceIds.includes(device.deviceId) && (
                              <> · {t("account.deviceAuthorized")}</>
                            )}
                          </p>
                        </div>
                        {deviceAuthorization(device)}
                        {!controller && (
                          <Button
                            variant="neutral"
                            disabled={
                              !device.online ||
                              !!requests?.length ||
                              actionsDisabled
                            }
                            onClick={() =>
                              mutate(
                                () =>
                                  assistanceAccountApi.request(device.deviceId),
                                { request: true },
                              )
                            }
                          >
                            {t("account.connect")}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null,
          )
        ) : (
          <p className="text-caption text-fg-2">{t("account.empty")}</p>
        ))
      )}
    </div>
  );
}

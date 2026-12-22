import { isTauri } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  assistanceAccountApi,
  type IncomingAssistanceRequest,
} from "./accountApi";
import {
  assistanceHostStatus,
  assistanceHostStop,
  assistanceHostSync,
  assistanceHostWindow,
  type AssistanceHostStatus,
  type AssistanceHostStop,
} from "./hostEvents";
import { RemoteAssistanceSession } from "./session";

function isAssistanceHost() {
  if (
    !isTauri() ||
    !/Windows/i.test(navigator.userAgent) ||
    window.isSecureContext !== true ||
    typeof RTCPeerConnection !== "function" ||
    new URLSearchParams(window.location.search).get("remoteAssistanceHost") !==
      "1"
  )
    return false;
  try {
    return getCurrentWebviewWindow().label === assistanceHostWindow;
  } catch {
    return false;
  }
}

export function startAssistanceHost(): (() => void) | undefined {
  if (!isAssistanceHost()) return;
  const attempted = new Set<string>();
  let alive = true;
  let ready = false;
  let opening = false;
  let settingRevision = 0;
  let incomingRevision = 0;
  let active:
    | { request: IncomingAssistanceRequest; transport: RemoteAssistanceSession }
    | undefined;

  function publish() {
    const status: AssistanceHostStatus = {
      ready,
      session: active?.request,
    };
    void emitTo("main", assistanceHostStatus, status).catch(() => undefined);
  }

  function finish(requestId: string) {
    void assistanceAccountApi.finish(requestId).catch(() => undefined);
  }

  function reject(requestId: string) {
    return assistanceAccountApi
      .rejectUnattended(requestId)
      .catch(() => undefined);
  }

  async function accept(display: IncomingAssistanceRequest) {
    const { requestId } = display;
    if (
      !alive ||
      !ready ||
      attempted.has(requestId) ||
      active?.request.requestId === requestId
    )
      return;
    attempted.add(requestId);
    if (opening || active) {
      await reject(requestId);
      return;
    }
    const epoch = settingRevision;
    opening = true;
    let approved = false;
    try {
      const request = await assistanceAccountApi.acceptUnattended(requestId);
      if (!alive || !ready || epoch !== settingRevision) {
        if (request.requestId === requestId && request.status === "approved")
          finish(requestId);
        return;
      }
      if (
        request.requestId !== requestId ||
        request.status !== "approved" ||
        request.connection?.role !== "host"
      ) {
        if (request.requestId === requestId && request.status === "approved")
          finish(requestId);
        else if (request.status !== "rejected") await reject(requestId);
        return;
      }
      approved = true;

      const transport = new RemoteAssistanceSession("host", {
        update(snapshot) {
          if (snapshot.phase !== "ended" || active?.transport !== transport)
            return;
          active = undefined;
          finish(requestId);
          publish();
          if (alive) void synchronize();
        },
      });
      active = { request: display, transport };
      publish();
      void transport
        .connect({ ...request.connection, unattendedRequestId: requestId })
        .catch(() => transport.end("connectionFailed"));
    } catch {
      if (approved) finish(requestId);
      else if (alive && epoch === settingRevision) await reject(requestId);
    } finally {
      opening = false;
      if (alive && ready && !active) void synchronize();
    }
  }

  async function synchronize() {
    const revision = ++incomingRevision;
    try {
      const requests = await assistanceAccountApi.incoming();
      if (!alive || revision !== incomingRevision) return;
      const pending = new Set(requests.map(({ requestId }) => requestId));
      for (const requestId of attempted) {
        if (!pending.has(requestId)) attempted.delete(requestId);
      }
      for (const request of requests) void accept(request);
    } catch {
      // The native account service retries its roster independently.
    }
  }

  function stop() {
    settingRevision += 1;
    incomingRevision += 1;
    ready = false;
    active?.transport.end();
    publish();
  }

  async function readSetting() {
    const revision = ++settingRevision;
    ready = false;
    const setting = await assistanceAccountApi
      .unattended()
      .catch(() => undefined);
    if (!alive || revision !== settingRevision) return;
    ready =
      setting?.enabled === true &&
      setting.available === true &&
      (setting.accountLoginConfigured === true
        ? setting.accountLoginEnabled === true &&
          setting.accountLoginAvailable === true
        : !setting.requiresDeviceAuthorization ||
          !!setting.authorizedDeviceId ||
          (setting.authorizedDeviceIds?.length ?? 0) > 0);
    if (!ready) active?.transport.end();
    publish();
    if (ready) await synchronize();
  }

  const listeners = [
    listen<IncomingAssistanceRequest>(
      "remote-assistance-incoming",
      ({ payload }) => {
        incomingRevision += 1;
        void accept(payload);
      },
    ),
    listen("remote-assistance-incoming-changed", () => void synchronize()),
    listen("remote-assistance-account-changed", () => {
      stop();
      attempted.clear();
      void readSetting();
    }),
    listen("remote-assistance-unattended-changed", () => void readSetting()),
    listen(assistanceHostSync, publish),
    listen<AssistanceHostStop>(assistanceHostStop, ({ payload }) => {
      if (payload?.requestId) {
        if (active?.request.requestId === payload.requestId)
          active.transport.end();
      } else stop();
    }),
  ].map((listener) => listener.catch(() => undefined));

  void Promise.all(listeners).then((registered) => {
    if (!alive) return;
    if (registered.every(Boolean)) void readSetting();
    else dispose();
  });

  function dispose() {
    if (!alive) return;
    alive = false;
    stop();
    window.removeEventListener("pagehide", dispose);
    for (const listener of listeners)
      void listener.then((unlisten) => unlisten?.());
  }

  window.addEventListener("pagehide", dispose);
  return dispose;
}

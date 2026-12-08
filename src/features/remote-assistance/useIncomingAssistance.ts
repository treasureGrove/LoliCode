import { isTauri } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "@/lib/toast";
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
} from "./hostEvents";

const activeId = (requestId: string) => `remote-assistance-active:${requestId}`;

export function useIncomingAssistance() {
  const { t } = useTranslation("remoteAssistance");
  const translate = useRef(t);
  translate.current = t;

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let activeRequestId: string | undefined;

    const showSession = (session?: IncomingAssistanceRequest) => {
      if (activeRequestId === session?.requestId) return;
      if (activeRequestId) toast.dismiss(activeId(activeRequestId));
      activeRequestId = session?.requestId;
      if (!session) return;
      const { requestId, deviceName } = session;
      const t = translate.current;
      toast.info(t("account.unattendedActive", { name: deviceName }), {
        id: activeId(requestId),
        duration: Infinity,
        action: {
          label: t("end"),
          async onClick() {
            await assistanceAccountApi.finish(requestId).catch(() => undefined);
            await emitTo(assistanceHostWindow, assistanceHostStop, {
              requestId,
            }).catch(() => undefined);
          },
        },
      });
    };
    const reset = () => showSession();

    const listeners = [
      listen("remote-assistance-account-changed", reset),
      listen<AssistanceHostStatus>(assistanceHostStatus, ({ payload }) => {
        if (!active || !payload || typeof payload.ready !== "boolean") return;
        showSession(payload.session);
      }),
    ].map((listener) => listener.catch(() => undefined));
    void Promise.all(listeners).then(() => {
      if (!active) return;
      void emitTo(assistanceHostWindow, assistanceHostSync).catch(
        () => undefined,
      );
    });
    window.addEventListener("pagehide", reset);

    return () => {
      active = false;
      reset();
      window.removeEventListener("pagehide", reset);
      for (const listener of listeners)
        void listener.then((unlisten) => unlisten?.());
    };
  }, []);
}

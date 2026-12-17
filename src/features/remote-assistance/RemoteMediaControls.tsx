import {
  FileDown,
  FileUp,
  Files,
  ImageDown,
  ImageUp,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { RemoteAssistanceSession, AssistanceSnapshot } from "./session";

export function RemoteMediaControls({
  session,
  snapshot,
}: {
  session: RefObject<RemoteAssistanceSession | undefined>;
  snapshot: AssistanceSnapshot;
}) {
  const { t } = useTranslation("remoteAssistance");
  const picker = useRef<HTMLInputElement>(null);
  const owner = useRef<RemoteAssistanceSession["transferOwner"]>();
  const { audio, transfer, transferAvailable } = snapshot;
  const viewer = snapshot.role === "viewer";
  const busy =
    !!transfer &&
    ["pending", "saving", "sending", "receiving"].includes(transfer.status);
  const status =
    transfer &&
    `${t(`media.${transfer.status}`)}${transfer.percent === undefined ? "" : " " + transfer.percent + "%"}`;
  const soundOn = audio === "on" || audio === "pending";
  if (!snapshot.control || !snapshot.channelReady) return null;
  return (
    <>
      {audio && (viewer || soundOn) && (
        <Button
          variant="neutral"
          aria-pressed={soundOn}
          onClick={() => session.current?.setSystemAudio(!soundOn)}
        >
          {soundOn ? (
            <Volume2 className="size-4" />
          ) : (
            <VolumeX className="size-4" />
          )}
          {t(
            audio === "pending"
              ? "media.starting"
              : audio === "on"
                ? "media.off"
                : audio === "error"
                  ? "media.retry"
                  : "media.audio",
          )}
        </Button>
      )}
      {viewer && transferAvailable && (
        <>
          <input
            ref={picker}
            hidden
            type="file"
            aria-label={t("media.sendFile")}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (
                file &&
                owner.current &&
                session.current?.transferOwner === owner.current
              )
                session.current.transfer("file", true, file);
              owner.current = undefined;
            }}
          />
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="neutral">
                <Files className="size-4" />
                {t("media.title")}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              className="remote-clipboard-menu"
              aria-label={t("media.title")}
            >
              <p className="text-caption text-fg-2">{t("media.help")}</p>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  owner.current = session.current?.transferOwner;
                  picker.current?.click();
                }}
              >
                <FileUp className="size-4" />
                {t("media.sendFile")}
              </Button>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => session.current?.transfer("file", false)}
              >
                <FileDown className="size-4" />
                {t("media.getFile")}
              </Button>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => session.current?.transfer("image", true)}
              >
                <ImageUp className="size-4" />
                {t("media.sendImage")}
              </Button>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => session.current?.transfer("image", false)}
              >
                <ImageDown className="size-4" />
                {t("media.getImage")}
              </Button>
              {busy && (
                <Button
                  variant="neutral"
                  onClick={() => session.current?.cancelTransfer()}
                >
                  {t("media.cancel")}
                </Button>
              )}
              {status && (
                <span role="status" className="text-caption">
                  {status}
                </span>
              )}
            </PopoverContent>
          </Popover>
        </>
      )}
      {status && (
        <span role="status" className="text-caption text-fg-2">
          {status}
        </span>
      )}
    </>
  );
}

import {
  ChevronDown,
  Clipboard,
  ClipboardPaste,
  Copy,
  Download,
  Upload,
} from "lucide-react";
import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { copyText } from "@/lib/clipboard";
import {
  clipboardError,
  clipboardTextError,
  type ClipboardAction,
  type ClipboardError,
} from "./clipboard";
import type { AssistanceSnapshot, RemoteAssistanceSession } from "./session";

const shortcuts = [
  ["A", "selectAll"],
  ["C", "copy"],
  ["V", "paste"],
  ["Z", "undo"],
  ["Y", "redo"],
] as const;

const transfers = [
  ["sendPaste", ClipboardPaste],
  ["copyRead", Copy],
  ["write", Upload],
  ["read", Download],
] as const;

type Action = ClipboardAction | "sendPaste";
const progress = [
  "pending",
  "received",
  "sent",
  "pasteSent",
  "keySent",
] as const;
type Status =
  | ClipboardError
  | "timeout"
  | "localWriteFailed"
  | (typeof progress)[number];

export function canUseClipboard(snapshot: AssistanceSnapshot) {
  return (
    snapshot.role === "viewer" &&
    snapshot.phase === "connected" &&
    snapshot.control &&
    snapshot.channelReady &&
    snapshot.clipboardAvailable
  );
}

export function useRemoteClipboard(
  session: RefObject<RemoteAssistanceSession | undefined>,
) {
  const [status, setStatus] = useState<Status | null>(null);
  const [manual, setManual] = useState<"write" | "sendPaste" | null>(null);
  const pending = useRef<symbol>();

  // Invalidate asynchronous OS permission prompts as soon as the grant changes,
  // even if React batches a subsequent grant for the same connection.
  const reset = useCallback(() => {
    pending.current = undefined;
    setStatus(null);
    setManual(null);
  }, []);

  async function run(action: Action, pasted?: string) {
    const owner = session.current;
    if (!owner || pending.current) return;
    const id = Symbol();
    pending.current = id;
    const current = () => pending.current === id && session.current === owner;
    setStatus("pending");
    setManual(null);
    try {
      if (action === "write" || action === "sendPaste") {
        let text: string;
        try {
          text = pasted ?? (await navigator.clipboard.readText());
        } catch {
          // Some WebViews only expose clipboard content during a paste event.
          if (current()) {
            setStatus(null);
            setManual(action);
          }
          return;
        }
        if (!current()) return;
        const error = clipboardTextError(text);
        if (error) throw new Error(error);
        await owner.requestClipboard(
          action === "write" ? "write" : "paste",
          text,
        );
        if (current()) setStatus(action === "write" ? "sent" : "pasteSent");
      } else if (action === "read" || action === "copyRead") {
        const text = await owner.requestClipboard(action);
        if (!current()) return;
        if (text === null) throw new Error("empty");
        const error = clipboardTextError(text);
        if (error) throw new Error(error);
        try {
          await copyText(text);
          if (current()) setStatus("received");
        } catch {
          if (current()) setStatus("localWriteFailed");
        }
      } else {
        await owner.requestClipboard(action);
        if (current()) setStatus("keySent");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : undefined;
      if (current())
        setStatus(message === "timeout" ? message : clipboardError(message));
    } finally {
      if (current()) pending.current = undefined;
    }
  }

  function shortcut(event: KeyboardEvent<HTMLVideoElement>) {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.shiftKey ||
      event.altKey ||
      event.nativeEvent.isComposing
    )
      return false;
    const key = shortcuts.find(([letter]) => event.code === `Key${letter}`);
    if (!key) return false;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void run(key[1]);
    return true;
  }

  return { reset, shortcut, run, status, manual };
}

export function RemoteClipboardControls({
  run,
  status,
  manual,
  reset,
}: ReturnType<typeof useRemoteClipboard>) {
  const { t } = useTranslation("remoteAssistance");
  const [open, setOpen] = useState(false);
  const busy = status === "pending";
  const failed = status && !progress.some((code) => status === code);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next && !busy) reset();
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="neutral">
          <Clipboard aria-hidden="true" className="size-4" />
          {t("clipboard.title")}
          <ChevronDown aria-hidden="true" className="size-3" />
        </Button>
      </PopoverTrigger>
      {!open && failed && (
        <span role="alert" className="text-caption text-danger">
          {t(`clipboard.${status}`)}
        </span>
      )}
      <PopoverContent
        className="remote-clipboard-menu"
        aria-label={t("clipboard.title")}
      >
        <p className="text-caption text-fg-2">{t("clipboard.help")}</p>
        {transfers.map(([action, Icon]) => (
          <Button
            key={action}
            variant="quiet"
            disabled={busy}
            onClick={() => void run(action)}
          >
            <Icon aria-hidden="true" className="size-4" />
            {t(`clipboard.${action}`)}
          </Button>
        ))}
        {manual && (
          <input
            autoFocus
            autoComplete="off"
            onBeforeInput={(event) => event.preventDefault()}
            className="rounded-control border border-border bg-subtle p-2 text-caption"
            aria-label={t("clipboard.manual")}
            placeholder={t("clipboard.manual")}
            onPaste={(event) => {
              event.preventDefault();
              void run(manual, event.clipboardData.getData("text/plain"));
            }}
          />
        )}
        <p className="border-t border-border pt-2 text-caption text-fg-2">
          {t("clipboard.shortcuts")}
        </p>
        <div role="group" aria-label={t("clipboard.shortcuts")}>
          {shortcuts.map(([letter, action]) => (
            <Button
              key={letter}
              disabled={busy}
              variant="neutral"
              size="sm"
              title={`Ctrl+${letter}`}
              onClick={() => void run(action)}
            >
              {t(`clipboard.${action}`)}
            </Button>
          ))}
        </div>
        <span
          role="status"
          className={
            failed ? "text-caption text-danger" : "text-caption text-fg-2"
          }
        >
          {status ? t(`clipboard.${status}`) : null}
        </span>
      </PopoverContent>
    </Popover>
  );
}

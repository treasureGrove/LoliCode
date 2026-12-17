// A separate capability keeps older peers' exact drag/text handshake intact.
// Only the header is delimited. The rest is verbatim UTF-8, including colons,
// tabs and newlines, so even the largest message fits a 16 KiB SCTP payload.
export const clipboardCapability = "input-capabilities:clipboard-v1:";
export const clipboardPrefix = "clipboard-v1:";
const maxTextBytes = 12 * 1024;
export const maxClipboardFrame = maxTextBytes + 80;
const actions = [
  "read",
  "copyRead",
  "write",
  "paste",
  "copy",
  "selectAll",
  "undo",
  "redo",
] as const;
export type ClipboardAction = (typeof actions)[number];
const errors = [
  "empty",
  "tooLarge",
  "invalid",
  "unavailable",
  "denied",
] as const;
export type ClipboardError = (typeof errors)[number];
export type ClipboardRequest = {
  type: "clipboard";
  id: number;
  action: ClipboardAction;
  text?: string;
};

export function clipboardTextError(text: string) {
  if (!text.length) return "empty";
  if (text.length > maxTextBytes) return "tooLarge";
  if (/[\u0000\ud800-\udfff]/u.test(text)) return "invalid";
  return new TextEncoder().encode(text).length > maxTextBytes
    ? "tooLarge"
    : null;
}

export function clipboardError(value: unknown): ClipboardError {
  return errors.find((code) => value === code) ?? "unavailable";
}

export function requestError(action: ClipboardAction, text?: string) {
  if (!actions.includes(action)) return "invalid";
  if (text === undefined) return action === "write" ? "empty" : null;
  if (action !== "write" && action !== "paste") return "invalid";
  return clipboardTextError(text);
}

export function clipboardFrame(
  grant: string,
  id: number,
  operation: ClipboardAction | ClipboardError | "ok",
  text?: string,
) {
  return [
    clipboardPrefix + grant,
    id,
    operation,
    ...(text === undefined ? [] : [text]),
  ].join(":");
}

function parseFrame(message: string, grant: string) {
  if (
    message.length > maxClipboardFrame ||
    !message.startsWith(clipboardPrefix + grant + ":")
  )
    return;
  const header = message.slice(clipboardPrefix.length + grant.length + 1);
  const match = /^([1-9]\d{0,8}):([a-zA-Z]+)(?::([\s\S]*))?$/.exec(header);
  if (!match) return;
  return { id: Number(match[1]), op: match[2], text: match[3] };
}

export function readClipboardRequest(
  message: string,
  grant: string,
): ClipboardRequest | undefined {
  const frame = parseFrame(message, grant);
  if (!frame) return;
  const action = actions.find((name) => name === frame.op);
  if (!action || requestError(action, frame.text)) return;
  return { type: "clipboard", id: frame.id, action, text: frame.text };
}

// Only one pending user gesture can consume a response. Never retain text in snapshots.
export class ClipboardClient {
  private sequence = 0;
  private pending?: {
    id: number;
    read: boolean;
    timer: ReturnType<typeof setTimeout>;
    resolve: (value: string | null) => void;
    reject: (reason: Error) => void;
  };

  async request(
    grant: string,
    send: (wire: string) => boolean,
    action: ClipboardAction,
    text?: string,
  ) {
    const error = requestError(action, text);
    if (error) throw new Error(error);
    if (this.pending) throw new Error("unavailable");
    const id = ++this.sequence;
    return new Promise<string | null>((resolve, reject) => {
      this.pending = {
        id,
        read: action === "read" || action === "copyRead",
        resolve,
        reject,
        timer: setTimeout(() => this.cancel("timeout"), 5000),
      };
      if (!send(clipboardFrame(grant, id, action, text)))
        this.cancel("unavailable");
    });
  }

  receive(message: string, grant: string) {
    const pending = this.pending;
    if (!pending) return;
    const reply = parseFrame(message, grant);
    if (!reply || reply.id !== pending.id) return;
    if (reply.op !== "ok") return this.cancel(clipboardError(reply.op));
    if (pending.read) {
      const error = clipboardTextError(reply.text ?? "");
      if (error) return this.cancel(error);
    } else if (reply.text !== undefined) return this.cancel("invalid");
    clearTimeout(pending.timer);
    this.pending = undefined;
    pending.resolve(reply.text ?? null);
  }

  cancel(error = "denied") {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.reject(new Error(error));
    this.pending = undefined;
  }
}

import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";

export const transferChannelLabel = "remote-assistance-transfer-v1";
const maxBytes = 32 * 1024 * 1024;
const chunkBytes = 9216;
const highWater = 256 * 1024;
const idleMs = 120_000;
const kind = z.enum(["file", "image"]);
const issue = z.enum([
  "denied",
  "unavailable",
  "cancelled",
  "tooLarge",
  "invalid",
  "empty",
  "timeout",
]);
const name = z
  .string()
  .min(1)
  .max(180)
  .refine(
    (value) =>
      value.trim() !== "" &&
      ![".", ".."].includes(value.trim()) &&
      !/[\\/\u0000-\u001f\u007f\ud800-\udfff]/u.test(value),
  );
const metadata = z.object({
  name,
  size: z.number().int().min(1).max(maxBytes),
});
const header = {
  grant: z.string().regex(/^[a-f0-9]{32}$/),
  id: z.number().int().min(1).max(999999999),
};
const simple = z.object(header);
const frameSchema = z.discriminatedUnion("type", [
  simple.extend({ type: z.literal("get"), kind }).strict(),
  simple.extend({ type: z.literal("offer"), kind, ...metadata.shape }).strict(),
  simple.extend({ type: z.literal("ready") }).strict(),
  simple
    .extend({
      type: z.literal("chunk"),
      index: z.number().int().nonnegative(),
      data: z.string().min(4).max(12288),
    })
    .strict(),
  simple.extend({ type: z.literal("done") }).strict(),
  simple.extend({ type: z.literal("error"), code: issue }).strict(),
]);

export type TransferKind = z.infer<typeof kind>;
export interface TransferPayload {
  name: string;
  data: string;
}
export type TransferState = {
  status:
    | "pending"
    | "sending"
    | "receiving"
    | "saving"
    | "done"
    | z.infer<typeof issue>;
  percent?: number;
};
export interface TransferIO {
  read: (
    kind: TransferKind,
    jobId: number,
    file?: File,
  ) => Promise<TransferPayload>;
  save: (
    kind: TransferKind,
    jobId: number,
    payload: TransferPayload,
  ) => Promise<void>;
  cancel?: (jobId: number) => void;
}
interface Job {
  id: number;
  kind: TransferKind;
  phase:
    | "loading"
    | "request"
    | "accept"
    | "sending"
    | "receiving"
    | "saving"
    | "ack";
  name: string;
  size: number;
  index: number;
  data: string[];
}

function validateBlock(data: string, size: number) {
  if (
    data.length !== Math.ceil(size / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  )
    throw new Error("invalid");
  const bytes = atob(data);
  if (bytes.length !== size || btoa(bytes) !== data) throw new Error("invalid");
}

function checkPng(data: string) {
  const head = atob(data.slice(0, 32));
  if (
    head.length !== 24 ||
    !head.startsWith("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
  )
    throw new Error("invalid");
  const view = new DataView(
    Uint8Array.from(head, (c) => c.charCodeAt(0)).buffer,
  );
  const w = view.getUint32(16),
    h = view.getUint32(20);
  if (!w || !h) throw new Error("invalid");
  if (w > 8192 || h > 8192 || w * h > 16_777_216) throw new Error("tooLarge");
}

// A dedicated ordered channel and bounded queue leave input messages responsive.
// One instance belongs to exactly one control grant and never survives revocation.
export class MediaTransfer {
  private lastId = 0;
  private job?: Job;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private latestPercent = -1;
  constructor(
    private channel: RTCDataChannel,
    private grant: string,
    private host: boolean,
    private io: TransferIO,
    private update: (state: TransferState) => void,
  ) {
    channel.bufferedAmountLowThreshold = highWater / 2;
    channel.onbufferedamountlow = () => this.pump();
    channel.onmessage = (e) => this.receive(e.data);
  }

  start(type: TransferKind, send: boolean, file?: File) {
    if (this.host || this.job || this.disposed) return;
    const job = this.begin(this.lastId + 1, type, send ? "loading" : "request");
    if (send) void this.offer(job, file);
    else this.send(job, { type: "get", kind: type });
  }

  cancel() {
    if (this.job) this.fail(this.job, "cancelled");
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    if (this.job) this.cancelNative(this.job);
    this.job = undefined;
    this.channel.onmessage = null;
    this.channel.onbufferedamountlow = null;
  }

  private cancelNative(job: Job) {
    if (job.phase === "loading" || job.phase === "saving")
      this.io.cancel?.(job.id);
  }

  private begin(id: number, type: TransferKind, phase: Job["phase"]) {
    this.lastId = id;
    const job: Job = {
      id,
      kind: type,
      phase,
      name: "",
      size: 0,
      index: 0,
      data: [],
    };
    this.job = job;
    this.latestPercent = -1;
    this.touch(job);
    this.update({ status: "pending" });
    return job;
  }

  private touch(job: Job) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(job, "timeout"), idleMs);
  }

  private progress(job: Job, status: "sending" | "receiving") {
    const percent = Math.min(
      100,
      Math.floor((job.index * chunkBytes * 100) / job.size),
    );
    if (percent !== this.latestPercent) {
      this.latestPercent = percent;
      this.update({ status, percent });
    }
    this.touch(job);
  }

  private finish(job: Job, status: TransferState["status"]) {
    if (job !== this.job) return;
    if (status !== "done") this.cancelNative(job);
    clearTimeout(this.timer);
    this.job = undefined;
    this.update({ status });
  }

  private fail(job: Job, error: unknown) {
    if (job !== this.job) return;
    const code =
      issue.safeParse(error instanceof Error ? error.message : error).data ??
      "unavailable";
    this.send(job, { type: "error", code });
    this.finish(job, code);
  }

  private send(job: Job, frame: object) {
    if (this.job !== job) return false;
    try {
      if (this.channel.readyState !== "open") throw new Error();
      this.channel.send(
        JSON.stringify({ ...frame, id: job.id, grant: this.grant }),
      );
      return true;
    } catch {
      this.finish(job, "unavailable");
      return false;
    }
  }

  private async offer(job: Job, file?: File) {
    try {
      const payload = await this.io.read(job.kind, job.id, file);
      if (this.job !== job) return;
      const { name: filename, data } = payload;
      if (!data) throw new Error("empty");
      const size =
        (data.length / 4) * 3 -
        (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
      if (size > maxBytes) throw new Error("tooLarge");
      if (!metadata.safeParse({ name: filename, size }).success)
        throw new Error("invalid");
      if (job.kind === "image") checkPng(data);
      job.size = size;
      job.name = filename;
      job.data = [data];
      job.phase = "accept";
      this.touch(job);
      this.send(job, { type: "offer", kind: job.kind, name: filename, size });
    } catch (error) {
      this.fail(job, error);
    }
  }

  private pump() {
    const job = this.job;
    if (!job || job.phase !== "sending") return;
    while (
      this.channel.bufferedAmount < highWater &&
      job.index * chunkBytes < job.size
    ) {
      const index = job.index;
      const data = job.data[0].slice(index * 12288, (index + 1) * 12288);
      if (!this.send(job, { type: "chunk", index, data })) return;
      job.index++;
    }
    if (job.index * chunkBytes >= job.size) {
      job.phase = "ack";
      job.data = [];
    }
    this.progress(job, "sending");
  }

  private receive(value: unknown) {
    if (this.disposed || typeof value !== "string" || value.length > 16384)
      return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return;
    }
    const result = frameSchema.safeParse(parsed);
    if (!result.success) {
      const identifiers = simple.safeParse(parsed);
      if (
        this.job &&
        identifiers.success &&
        identifiers.data.grant === this.grant &&
        identifiers.data.id === this.job.id
      )
        this.fail(this.job, "invalid");
      return;
    }
    const frame = result.data;
    if (frame.grant !== this.grant) return;
    if (this.host && !this.job && frame.id > this.lastId) {
      if (frame.type === "get") {
        void this.offer(this.begin(frame.id, frame.kind, "loading"));
        return;
      }
      if (frame.type === "offer") this.begin(frame.id, frame.kind, "request");
    }
    const job = this.job;
    if (!job || job.id !== frame.id) return;
    if (frame.type === "error") return this.finish(job, frame.code);
    if (frame.type === "done" && job.phase === "ack")
      return this.finish(job, "done");
    if (frame.type === "ready" && job.phase === "accept") {
      job.phase = "sending";
      return this.pump();
    }
    if (
      frame.type === "offer" &&
      job.phase === "request" &&
      frame.kind === job.kind
    ) {
      job.size = frame.size;
      job.name = frame.name;
      job.phase = "receiving";
      this.progress(job, "receiving");
      this.send(job, { type: "ready" });
      return;
    }
    if (
      frame.type === "chunk" &&
      job.phase === "receiving" &&
      frame.index === job.index
    ) {
      try {
        validateBlock(
          frame.data,
          Math.min(chunkBytes, job.size - job.index * chunkBytes),
        );
        if (job.index === 0 && job.kind === "image") checkPng(frame.data);
      } catch (error) {
        return this.fail(job, error);
      }
      job.data.push(frame.data);
      job.index++;
      this.progress(job, "receiving");
      if (job.index * chunkBytes >= job.size) void this.save(job);
      return;
    }
    this.fail(job, "invalid");
  }

  private async save(job: Job) {
    job.phase = "saving";
    this.update({ status: "saving" });
    try {
      const data = job.data.join("");
      job.data = [];
      await this.io.save(job.kind, job.id, { name: job.name, data });
      if (this.job === job && this.send(job, { type: "done" }))
        this.finish(job, "done");
    } catch (error) {
      this.fail(job, error);
    }
  }
}

export function hostTransferIO(token: string): TransferIO {
  return {
    read: (kind, jobId) =>
      invoke<TransferPayload>("remote_assistance_transfer", {
        token,
        jobId,
        action: kind === "image" ? "readImage" : "pickFile",
      }),
    save: (kind, jobId, payload) =>
      invoke<void>("remote_assistance_transfer", {
        token,
        jobId,
        action: kind === "image" ? "writeImage" : "saveFile",
        ...payload,
      }),
    cancel: (jobId) => {
      void invoke("remote_assistance_transfer", {
        token,
        jobId,
        action: "cancel",
      }).catch(() => {});
    },
  };
}

function sanitizeOutgoingFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|%\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "_")
    .trim()
    .replace(/\.+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "document.bin";
  const stem = (cleaned.split(".")[0] ?? "").trimEnd().toUpperCase();
  const reserved =
    /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3])$/.test(
      stem,
    );
  const safe = reserved ? `_${cleaned}` : cleaned;
  if (safe.length <= 180) return safe;
  const dot = safe.lastIndexOf(".");
  if (dot > 0 && dot < safe.length - 1 && safe.length - dot <= 24) {
    const ext = safe.slice(dot);
    return safe.slice(0, Math.max(1, 180 - ext.length)).replace(/\.+$/g, "") + ext;
  }
  return safe.slice(0, 180).replace(/\.+$/g, "");
}

export const viewerTransferIO: TransferIO = {
  async read(kind, _jobId, file) {
    let blob: Blob | undefined = file;
    if (kind === "image") {
      const image = (await navigator.clipboard.read()).find((item) =>
        item.types.includes("image/png"),
      );
      blob = await image?.getType("image/png");
    }
    if (!blob?.size) throw new Error("empty");
    if (blob.size > maxBytes) throw new Error("tooLarge");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("unavailable"));
      reader.readAsDataURL(blob);
    });
    return {
      name: kind === "file" ? sanitizeOutgoingFileName(file!.name) : "clipboard.png",
      data,
    };
  },
  async save(kind, _jobId, { name, data }) {
    const parts: BlobPart[] = [];
    for (let i = 0; i < data.length; i += 12288) {
      parts.push(
        Uint8Array.from(atob(data.slice(i, i + 12288)), (c) => c.charCodeAt(0)),
      );
    }
    const blob = new Blob(parts, {
      type: kind === "image" ? "image/png" : "application/octet-stream",
    });
    if (kind === "image")
      return navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name.replace(/[<>:"|?*]/g, "_");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  },
};

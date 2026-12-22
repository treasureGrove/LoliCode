import path from "node:path";
import { legacyDirectoryProjection } from "./host-legacy-directory.mjs";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import { Context } from "@deepseek-ai/cordis";
import { TYPERT_REMOTE } from "@deepseek-ai/dsh-api-session-controller/remote";
import { logCold, logMissing, logUnreadable, sessionMarkdownError } from "./host-session-markdown.mjs";

export const nativeTooLarge = "LOLICODE_SESSION_NATIVE_TOO_LARGE";
export const nativeChildNotOwned = "LOLICODE_SESSION_NATIVE_CHILD_NOT_OWNED";
const maximumBytes = 8 * 1024 * 1024;
const maximumPendingOutput = 16 * 1024 * 1024;
const maximumImageBytes = 4 * 1024 * 1024;
const maximumImagePixels = 4 * 1024 * 1024;
const maximumImageDimension = 8192;
const nativeImageUnavailable = "LOLICODE_SESSION_NATIVE_IMAGE_UNAVAILABLE";
const validId = /^[A-Za-z0-9_-]{1,128}$/;
const readers = new WeakMap();
function nativeReaderScope() {}

export function nativePagination(request = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).some((key) => !["beforeSeq", "throughSeq", "maxMessages"].includes(key))) {
    throw new Error("Invalid native session pagination");
  }
  const result = {};
  for (const key of ["beforeSeq", "throughSeq", "maxMessages"]) {
    const value = request[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < (key === "maxMessages" ? 1 : 0) ||
        (key === "maxMessages" && value > 200)) throw new Error("Invalid native session pagination");
    result[key] = value;
  }
  return { maxMessages: 50, ...result };
}

async function installReader(ctx) {
  const scope = ctx.plugin(nativeReaderScope);
  await scope.await();
  const owner = scope.ctx;
  try {
    await owner.plugin(legacyDirectoryProjection).await();
    // These are the real upstream services, activated only on the first native
    // read. Connection is carrier-neutral: no Web Server or HTTP port is added.
    for (const [name, service] of [
      ["@deepseek-ai/dsh-client-connection", "connection"],
      ["@deepseek-ai/dsh-workspace", "workspaceRegistry"],
      ["@deepseek-ai/dsh-client-file-upload", "fileUploads"],
      ["@deepseek-ai/dsh-api-session-controller", "sessionController"],
      ["@deepseek-ai/dsh-session-stats"],
      ["@deepseek-ai/dsh-session-turn-outline"],
    ]) {
      if (service && ctx.get(service)) continue;
      const plugin = await import(name);
      await owner.plugin(plugin.default ?? plugin).await();
    }
    // Dynamic plugins are not Loader roster rows. Register the unchanged public
    // generated Host manifest when the roster has not already registered it.
    if (!ctx.typert.getPackage("@deepseek-ai/dsh-api-session-controller", "host")) {
      const { TYPERT } = await import("@deepseek-ai/dsh-api-session-controller/typert");
      owner.effect(() => ctx.typert.register(TYPERT), "native session generated contract");
    }
    return owner.get("connection").createPeer({ principal: { kind: "owner" }, interactions: "none" });
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}

async function readerPeer(ctx) {
  const host = ctx[Context.root];
  let ready = readers.get(host);
  if (!ready) {
    ready = installReader(host);
    readers.set(host, ready);
  }
  try {
    return await ready;
  } catch (error) {
    if (readers.get(host) === ready) readers.delete(host);
    throw error;
  }
}

/** Install official observation before the first Agent can emit stream frames. */
export async function prepareNativeSession(ctx) {
  await readerPeer(ctx);
}

export function boundedNativeSession(result) {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maximumBytes) throw new Error(nativeTooLarge);
  return result;
}

export function notifyNativeSessionFrame(transport, output, subscriptionId, frame) {
  // Never wait on the shared SDK carrier: that would move the backlog into the
  // upstream listener and delay execution traffic. Stop only this observer.
  if (output.writableLength > maximumPendingOutput) throw new Error("LOLICODE_SESSION_NATIVE_FOLLOW_BACKLOG");
  transport.notify("lolicode/session.native-follow", { subscriptionId, frame });
}

export function nativeSessionError(error) {
  if (error?.message === nativeTooLarge) return nativeTooLarge;
  if (error?.message === nativeChildNotOwned) return nativeChildNotOwned;
  if (error?.message === logCold || error?.code === "gateway/cancelled" ||
      error?.name === "TimeoutError" || error?.name === "AbortError") return logCold;
  if (error?.code === "session/not-found" || error?.code === "subagent/not-found") return logMissing;
  return sessionMarkdownError(error);
}

export function findLocalCatalogChild(entries, id) {
  return entries?.find(entry => entry.id === id && (entry.mode === "one-shot" || entry.mode === "continuable"));
}

async function nativeSessionAccess(ctx, sessionId, parentId) {
  const host = ctx[Context.root];
  const peer = await readerPeer(host);
  if (parentId !== undefined) {
    // The desktop supplied a verified root's private store. Authorize this
    // exact direct edge using the official projection of the parent's own log.
    // The official address validator then checks the child's header and descriptor.
    using parent = await host.sessionQuery.observeSession(parentId, { signal: AbortSignal.timeout(30_000) });
    const entry = findLocalCatalogChild(parent.projections?.values.subagentCatalog, sessionId);
    if (!entry || parent.header.origin === "subagent") throw new Error(nativeChildNotOwned);
    return { host, peer, address: { kind: "subagent", parentSessionId: parentId, childSessionId: sessionId, mode: entry.mode } };
  }
  const header = host.sessions.get(sessionId)?.header ?? (await host.sessionPersistence.stat(sessionId))?.header;
  const address = header?.origin === "subagent"
    ? { kind: "subagent", parentSessionId: header.parentSession, childSessionId: sessionId, mode: "unknown" }
    : { kind: "session", sessionId };
  return { host, peer, address };
}

/** Caller must establish desktop root/child ownership before invoking this. */
export async function readNativeSession(ctx, sessionId, request = {}, parentId) {
  const pagination = nativePagination(request);
  const { host, peer, address } = await nativeSessionAccess(ctx, sessionId, parentId);
  const signal = AbortSignal.timeout(30_000);
  async function invoke(method, request) {
    const descriptor = TYPERT_REMOTE.methods[`session/${method}`];
    const args = { request };
    descriptor.input({ strict: true }).create().parse(args);
    const result = await host.typertGateway.invoke({ namespace: "session", method, args, peer, signal });
    // Validate with the generated official contract, returning the original
    // value so validation cannot strip additional fields from event envelopes.
    descriptor.result.create().parse(result);
    return result;
  }
  const page = await invoke("events", { address, ...pagination });
  const projections = await invoke("projections", { sessionId });
  const state = await invoke("state", { sessionId });
  // Projection/state reads can be newer than the fixed history cut while an
  // Agent is running; their own official cursors remain intact.
  return boundedNativeSession({ page, projections, state });
}

/** Passive stream; caller owns cancellation and desktop session authorization. */
export async function followNativeSession(ctx, sessionId, request, signal) {
  const pagination = nativePagination(request);
  if (pagination.beforeSeq !== undefined || pagination.throughSeq !== undefined) throw new Error("Invalid native follow parameters");
  const { host, peer, address } = await nativeSessionAccess(ctx, sessionId);
  const descriptor = TYPERT_REMOTE.methods["session/follow"];
  // Observe both the official committed journal and transient attempt frames.
  // assistantStream only binds observation; omitting activate avoids promotion
  // or a new Agent/turn when opening the default conversation.
  const args = { request: { address, assistantStream: true, maxMessages: pagination.maxMessages } };
  descriptor.input({ strict: true }).create().parse(args);
  const source = await host.typertGateway.stream({ namespace: "session", method: "follow", args, peer, signal });
  return (async function* () {
    for await (const frame of source) {
      descriptor.result.create().parse(frame);
      yield boundedNativeSession(frame);
    }
  })();
}

async function readColdNative(sessions, sessionId, request, suppliedHome, parentId) {
  if (!path.isAbsolute(sessions ?? "") || !validId.test(sessionId ?? "") ||
      (parentId !== undefined && (!validId.test(parentId) || parentId === sessionId))) {
    throw new Error(logUnreadable);
  }
  const pagination = nativePagination(request);
  const [{ mkdtemp, rm }, os] = await Promise.all([import("node:fs/promises"), import("node:os")]);
  const parent = path.resolve(os.tmpdir());
  if (suppliedHome !== undefined && !path.isAbsolute(suppliedHome)) throw new Error(logUnreadable);
  const home = suppliedHome ?? await mkdtemp(path.join(parent, "lolicode-native-read-"));
  let ctx;
  try {
    // The original sessions directory is only a read backend. Profiles,
    // credentials and disposable caches belong to a fresh helper HOME.
    process.env.DSH_HOME = home;
    process.env.DSH_TELEMETRY_DISABLED = "1";
    process.chdir(home);
    const { createNativeReaderContext } = await import("./host-native-reader-context.mjs");
    ctx = await createNativeReaderContext(home, sessions);
    return await readNativeSession(ctx, sessionId, pagination, parentId);
  } finally {
    try {
      if (ctx) await ctx.fiber.dispose();
    } finally {
      // Rust owns supplied directories, including timeout/forced-exit cleanup.
      // A standalone CLI still owns and cleans up its own disposable HOME.
      if (suppliedHome === undefined) {
        if (path.dirname(home) !== parent || !path.basename(home).startsWith("lolicode-native-read-")) throw new Error(logUnreadable);
        process.chdir(parent);
        await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function ownedDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || !samePath(await realpath(directory), directory)) {
    throw new Error(nativeImageUnavailable);
  }
}

async function verifyImageJournal(sessions, sessionId) {
  // The pinned backend locates an ID across direct project directories. Verify
  // the paths it can read without duplicating its project key or format logic.
  for (const project of await readdir(sessions, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDirectory = path.join(sessions, project.name);
    // The SDK probes legacy flat files with open(). Reject this obsolete
    // layout before it can follow a link or open a special file.
    for (const suffix of [".jsonl", ".jsonl.zstd"]) {
      try {
        await lstat(path.join(projectDirectory, sessionId + suffix));
        throw new Error(nativeImageUnavailable);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    const directory = path.join(projectDirectory, sessionId);
    try {
      await ownedDirectory(directory);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!/^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/u.test(entry.name)) continue;
      const journal = path.join(directory, entry.name);
      if (!entry.isFile() || (await lstat(journal)).nlink !== 1 || !samePath(await realpath(journal), journal)) {
        throw new Error(nativeImageUnavailable);
      }
    }
  }
}

async function copyImageForValidation(source, target, bytes, signal) {
  const before = await lstat(source, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(bytes) ||
      !samePath(await realpath(source), source)) throw new Error(nativeImageUnavailable);
  // The SDK reads an entire image object by path. Take a bounded snapshot from
  // a verified file handle, then let the official reader verify hash, media
  // type and dimensions in a disposable attachment store.
  const contents = Buffer.alloc(bytes + 1);
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.nlink !== 1n || actual.size !== before.size ||
        actual.dev !== before.dev || actual.ino !== before.ino) throw new Error(nativeImageUnavailable);
    let offset = 0;
    while (offset < contents.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== bytes) throw new Error(nativeImageUnavailable);
  } finally {
    await file.close();
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents.subarray(0, bytes), { flag: "wx", mode: 0o600, signal });
}

export async function readNativeImage(ctx, sessionId, request, project) {
  const sequence = Number(request?.eventSeq);
  if (!request || typeof request.eventSeq !== "string" || !/^(0|[1-9][0-9]{0,15})$/u.test(request.eventSeq) ||
      !Number.isSafeInteger(sequence) || !Number.isSafeInteger(request.blockIndex) || request.blockIndex < 0 ||
      !validId.test(sessionId ?? "") || typeof project !== "string" || !path.isAbsolute(project)) {
    throw new Error(nativeImageUnavailable);
  }
  const host = ctx[Context.root];
  const signal = AbortSignal.timeout(10_000);
  const live = host.sessions?.get(sessionId);
  let header;
  let event;
  if (live) {
    header = live.header;
    event = live.snapshotEvents().find((entry) => entry.seq === sequence);
  } else {
    await using journal = await host.sessionPersistence.open(sessionId, "read", { signal });
    header = journal.header;
    const result = await journal.read(sequence, 1, { signal });
    event = result.events[0];
  }
  if (!header || header.id !== sessionId || header.origin === "subagent" || header.parentSession !== undefined ||
      typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) || !samePath(header.cwd, project)) {
    throw new Error(nativeImageUnavailable);
  }
  const block = Array.isArray(event?.data?.content) ? event.data.content[request.blockIndex] : undefined;
  if (event?.seq !== sequence || event.type !== "user/message" || event.data.role !== "user" || block?.type !== "image") {
    throw new Error(nativeImageUnavailable);
  }
  const ref = block.attachment;
  const digest = typeof ref?.attachmentId === "string" && /^sha256:([a-f0-9]{64})$/u.exec(ref.attachmentId)?.[1];
  if (!digest || !["image/png", "image/jpeg", "image/webp"].includes(ref.mediaType) ||
      !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > maximumImageBytes ||
      ![ref.width, ref.height].every(side => Number.isSafeInteger(side) && side > 0 && side <= maximumImageDimension) ||
      ref.width * ref.height > maximumImagePixels) {
    throw new Error(nativeImageUnavailable);
  }
  const image = await host.attachments.readImage(ref, signal);
  return { mediaType: image.ref.mediaType, data: Buffer.from(image.data).toString("base64") };
}

async function readColdNativeImage(sessions, sessionId, request, scratchHome, project) {
  const sequence = Number(request?.eventSeq);
  if (!request || Object.keys(request).length !== 2 ||
      typeof request.eventSeq !== "string" || !/^(0|[1-9][0-9]{0,15})$/u.test(request.eventSeq) ||
      !Number.isSafeInteger(sequence) || !Number.isSafeInteger(request.blockIndex) || request.blockIndex < 0 ||
      !validId.test(sessionId ?? "") ||
      ![sessions, scratchHome, project].every((directory) => typeof directory === "string" && path.isAbsolute(directory)) ||
      path.basename(sessions) !== "sessions") throw new Error(nativeImageUnavailable);

  const ownerHome = path.dirname(sessions);
  if (samePath(ownerHome, scratchHome)) throw new Error(nativeImageUnavailable);
  await Promise.all([ownerHome, sessions, scratchHome].map(ownedDirectory));
  const signal = AbortSignal.timeout(10_000);
  await verifyImageJournal(sessions, sessionId);
  const [{ Context }, persistence, { default: Attachments }] = await Promise.all([
    import("@deepseek-ai/cordis"),
    import("@deepseek-ai/dsh-session-persistence-jsonl"),
    import("@deepseek-ai/dsh-attachment-local"),
  ]);
  const ctx = new Context();
  try {
    await ctx.plugin(persistence, { root: sessions }).await();
    await ctx.plugin(Attachments, { dshHome: scratchHome }).await();
    await using journal = await ctx.sessionPersistence.open(sessionId, "read", { signal });
    const { header } = journal;
    if (header.id !== sessionId || header.origin === "subagent" || header.parentSession !== undefined ||
        typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) || !samePath(header.cwd, project)) {
      throw new Error(nativeImageUnavailable);
    }
    const { events: [event] } = await journal.read(sequence, 1, { signal });
    const block = Array.isArray(event?.data?.content) ? event.data.content[request.blockIndex] : undefined;
    if (event?.seq !== sequence || event.type !== "user/message" || event.data.role !== "user" || block?.type !== "image") {
      throw new Error(nativeImageUnavailable);
    }
    const ref = block.attachment;
    const digest = typeof ref?.attachmentId === "string" && /^sha256:([a-f0-9]{64})$/u.exec(ref.attachmentId)?.[1];
    if (!digest || !["image/png", "image/jpeg", "image/webp"].includes(ref.mediaType) ||
        !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > maximumImageBytes ||
        ![ref.width, ref.height].every(side => Number.isSafeInteger(side) && side > 0 && side <= maximumImageDimension) ||
        ref.width * ref.height > maximumImagePixels) {
      throw new Error(nativeImageUnavailable);
    }
    const object = path.join("attachments", "v1", "objects", digest.slice(0, 2), digest);
    const target = ctx.attachments.imageHostPath(ref);
    if (!samePath(target, path.join(scratchHome, object))) throw new Error(nativeImageUnavailable);
    await copyImageForValidation(path.join(ownerHome, object), target, ref.bytes, signal);
    const image = await ctx.attachments.readImage(ref, signal);
    return { mediaType: image.ref.mediaType, data: Buffer.from(image.data).toString("base64") };
  } finally {
    await ctx.fiber.dispose();
  }
}

if (import.meta.main) {
  const imageMode = process.argv[2] === "--read-session-native-image";
  try {
    const [sessions, sessionId, request = "{}", home, parentId] = process.argv.slice(imageMode ? 3 : 2);
    if (Buffer.byteLength(request, "utf8") > 1024) throw new Error(logUnreadable);
    const parsed = JSON.parse(request);
    const result = imageMode
      ? await readColdNativeImage(sessions, sessionId, parsed, home, parentId)
      : await readColdNative(sessions, sessionId, parsed, home, parentId);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const message = imageMode ? nativeImageUnavailable : nativeSessionError(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = message === logMissing ? 2 : message === nativeTooLarge ? 3 : message === nativeChildNotOwned ? 4 : message === logCold ? 5 : 1;
  }
}

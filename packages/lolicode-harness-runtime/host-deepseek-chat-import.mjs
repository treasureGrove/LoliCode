import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, realpath, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Context } from "@deepseek-ai/cordis";
import Agents from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import * as connection from "@deepseek-ai/dsh-client-connection";
import Credentials from "@deepseek-ai/dsh-credentials-local";
import Importer from "@deepseek-ai/dsh-deepseek-chat-import";
import Attachments from "@deepseek-ai/dsh-attachment-local";
import Llm from "@deepseek-ai/dsh-llm";
import { SESSION_FORMAT_VERSION } from "@deepseek-ai/dsh-session";
import SessionData from "@deepseek-ai/dsh-session-data-persisted";
import { sessionFormatLogFilename } from "@deepseek-ai/dsh-session-format";
import * as persistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import Projections from "@deepseek-ai/dsh-session-projection";
import Sessions from "@deepseek-ai/dsh-session-store";
import { foldSessionTitle } from "@deepseek-ai/dsh-session-title";
import Storage from "@deepseek-ai/dsh-storage";
import * as storageDomain from "@deepseek-ai/dsh-storage-domain";
import * as storageJson from "@deepseek-ai/dsh-storage-json";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import Tools from "@deepseek-ai/dsh-tools";
import Typert from "@deepseek-ai/dsh-typert-registry";
import Workspace from "@deepseek-ai/dsh-workspace";

const maxRequestBytes = 64 * 1024;
const maxOutcomeBytes = 64 * 1024 * 1024;
const maxManifestBytes = 512 * 1024;
const limits = { maxUploadBytes: 512 * 1024 * 1024 };
const requestKeys = ["archivePath", "stageDirectory", "projectPath"];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const imageId = /^sha256:([0-9a-f]{64})$/u;
const marker = "LOLICODE_DSH_IMPORT_RESULT ";
const errorPrefix = "LOLICODE_DSH_IMPORT_";
const failureReasons = new Map([
  ["too-large", "TOO_LARGE"],
  ["unreadable-archive", "UNREADABLE_ARCHIVE"],
  ["missing-manifest", "MISSING_MANIFEST"],
  ["missing-index", "MISSING_INDEX"],
  ["unsupported-version", "UNSUPPORTED_VERSION"],
  ["no-conversations", "NO_CONVERSATIONS"],
  ["workspace-not-found", "WORKSPACE_NOT_FOUND"],
]);

class ImportError extends Error {
  constructor(reason) {
    super(errorPrefix + reason);
    this.reason = reason;
  }
}

async function readRequest() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new ImportError("INVALID_REQUEST");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks, size),
      ),
    );
  } catch {
    throw new ImportError("INVALID_REQUEST");
  }
}

function samePath(left, right) {
  return (
    path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right)) ===
    ""
  );
}

function containedRelative(parent, candidate) {
  const relative = path.relative(parent, candidate);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep)[0] === ".."
  ) {
    throw new ImportError("FAILED");
  }
  return relative;
}

async function scopedPaths(request) {
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).length !== requestKeys.length ||
    !requestKeys.every(
      (name) =>
        Object.hasOwn(request, name) &&
        typeof request[name] === "string" &&
        path.isAbsolute(request[name]) &&
        !request[name].includes("\0"),
    )
  ) {
    throw new ImportError("INVALID_REQUEST");
  }

  const requestedStage = path.resolve(request.stageDirectory);
  const stageStat = await lstat(requestedStage).catch(() => null);
  if (!stageStat?.isDirectory()) throw new ImportError("INVALID_REQUEST");
  const stage = await realpath(requestedStage);
  const archivePath = path.join(stage, "archive.zip");
  if (
    !samePath(path.resolve(request.archivePath), archivePath) ||
    !samePath(requestedStage, stage)
  ) {
    throw new ImportError("INVALID_REQUEST");
  }
  const archiveStat = await lstat(archivePath).catch(() => null);
  if (
    !archiveStat?.isFile() ||
    archiveStat.nlink !== 1 ||
    !samePath(archivePath, await realpath(archivePath))
  ) {
    throw new ImportError("INVALID_REQUEST");
  }
  if (archiveStat.size > limits.maxUploadBytes)
    throw new ImportError("TOO_LARGE");
  if (archiveStat.size === 0) throw new ImportError("UNREADABLE_ARCHIVE");

  const workspace = await realpath(request.projectPath).catch(() => null);
  if (!workspace || !(await stat(workspace)).isDirectory()) {
    throw new ImportError("WORKSPACE_NOT_FOUND");
  }
  const workspaceInStage = path.relative(
    path.toNamespacedPath(stage),
    path.toNamespacedPath(workspace),
  );
  if (
    !workspaceInStage ||
    (!path.isAbsolute(workspaceInStage) &&
      workspaceInStage.split(path.sep)[0] !== "..")
  ) {
    throw new ImportError("INVALID_REQUEST");
  }
  return { stage, archivePath, archiveStat, workspace };
}

/** The owner upload route creates a temporary Agent to commit each SessionData seed. */
export async function createChatImportContext(home) {
  const context = new Context();
  try {
    const plugins = [
      [persistence, { root: path.join(home, "sessions"), compression: "zstd" }],
      [Sessions],
      [SessionData],
      [Projections],
      [Agents],
      [Llm],
      [SystemPrompt],
      [Tools],
      [AgentLoop],
      [Storage],
      [storageJson, { root: path.join(home, "storages") }],
      [storageDomain, { backend: "json" }],
      [Workspace],
      [Attachments, { dshHome: home }],
      [Credentials, { dshHome: home, watch: false }],
      [connection],
      [Typert],
      // No model adapter, account service, or HTTP listener is mounted.
      [Importer, { ...limits, stagingDirectory: path.join(home, "cache", "deepseek-chat-import") }],
    ];
    for (const [plugin, config] of plugins) {
      await context
        .plugin(plugin, config ?? {})
        .await();
    }
    return context;
  } catch (error) {
    await context.fiber.dispose();
    throw error;
  }
}

async function readImportOutcome(response) {
  if (
    !response.ok ||
    !response.headers.get("content-type")?.startsWith("application/x-ndjson") ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new ImportError("FAILED");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let pending = "";
  let outcome;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxOutcomeBytes) throw new ImportError("FAILED");
      pending += decoder.decode(value, { stream: true });
      let end;
      while ((end = pending.indexOf("\n")) !== -1) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (
          outcome ||
          !frame ||
          (frame.type !== "progress" && frame.type !== "outcome")
        ) {
          throw new ImportError("FAILED");
        }
        if (frame.type === "outcome") {
          if (typeof frame.outcome?.ok !== "boolean")
            throw new ImportError("FAILED");
          outcome = frame.outcome;
        }
      }
    }
    pending += decoder.decode();
    if (pending.length || !outcome) throw new ImportError("FAILED");
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (!outcome.ok)
    throw new ImportError(
      failureReasons.get(outcome.error?.reason) ?? "FAILED",
    );
  return outcome.value;
}

async function submitArchive(context, workspace, archive, size) {
  const handler = context.connection.createSharedFetchHandler("/api");
  const url = new URL("http://127.0.0.1/api/deepseek-chat-import/archive");
  url.searchParams.set("workspaceId", workspace.id);
  if (handler.requestBodyMode({ method: "POST", url }) !== "streaming")
    throw new ImportError("FAILED");

  const peer = context.connection.createPeer({
    principal: { kind: "owner" },
    interactions: "none",
  });
  const stream = archive.createReadStream({
    start: 0,
    end: size - 1,
    autoClose: false,
  });
  try {
    const request = new Request(url, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(size),
      },
      body: Readable.toWeb(stream),
      duplex: "half",
    });
    return await readImportOutcome(await handler.fetch(request, peer));
  } finally {
    stream.destroy();
    await peer.dispose();
  }
}

async function ownedFile(home, source, expectedRelative) {
  if (
    containedRelative(home, source) !== expectedRelative ||
    !samePath(source, await realpath(source))
  ) {
    throw new ImportError("FAILED");
  }
  const facts = await lstat(source);
  if (
    !facts.isFile() ||
    facts.nlink !== 1 ||
    !Number.isSafeInteger(facts.size) ||
    facts.size <= 0
  ) {
    throw new ImportError("FAILED");
  }
  return { source, relative: expectedRelative, size: facts.size };
}

async function describeSession(context, home, id, workspace) {
  const snapshot = await context.sessionPersistence.stat(id);
  if (snapshot?.location?.kind !== "jsonl") throw new ImportError("FAILED");
  const journal = snapshot.location.path;
  const relative = containedRelative(home, journal);
  const journalParts = relative.split(path.sep);
  if (
    journalParts.length !== 4 ||
    journalParts[0] !== "sessions" ||
    journalParts[2] !== id ||
    journalParts[3] !==
      `${sessionFormatLogFilename(SESSION_FORMAT_VERSION)}.zstd`
  ) {
    throw new ImportError("FAILED");
  }
  const files = [await ownedFile(home, journal, relative)];
  if (files[0].size !== snapshot.sizeBytes) throw new ImportError("FAILED");

  // The official read handle validates the journal and decodes one Session at
  // a time. Collect only typed image blocks in its imported user messages.
  await using handle = await context.sessionPersistence.open(id, "read");
  const { header } = handle;
  if (
    header.id !== id ||
    header.version !== SESSION_FORMAT_VERSION ||
    !header.cwd ||
    !samePath(header.cwd, workspace.path) ||
    header.parentSession !== undefined ||
    header.origin === "subagent"
  ) {
    throw new ImportError("FAILED");
  }
  const { events } = await handle.read();
  const images = new Set();
  for (const event of events) {
    if (event.type !== "user/message") continue;
    for (const block of event.data.content) {
      if (block.type !== "image") continue;
      const reference = block.attachment;
      const digest = imageId.exec(reference.attachmentId)?.[1];
      if (!digest || reference.attachmentId.length !== 71)
        throw new ImportError("FAILED");
      if (images.has(digest)) continue;
      const attachment = await ownedFile(
        home,
        context.attachments.imageHostPath(reference),
        path.join("attachments", "v1", "objects", digest.slice(0, 2), digest),
      );
      if (attachment.size !== reference.bytes) throw new ImportError("FAILED");
      images.add(digest);
      files.push({ ...attachment, digest });
    }
  }
  const title = foldSessionTitle(events)?.title ?? "导入的 DeepSeek 会话";
  const createdAt = header.createdAt;
  // The temporary Agent can append lifecycle records after the imported turns.
  const updatedAt = events.findLast((event) => event.type === "turn/end")?.time;
  if (
    typeof title !== "string" ||
    !title ||
    Buffer.byteLength(title, "utf8") > limits.maxTitleBytes ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt < createdAt
  ) {
    throw new ImportError("FAILED");
  }
  return { session: { id, title, createdAt, updatedAt }, files };
}

async function stageFiles(prepared, id, files) {
  const disk = await statfs(prepared, { bigint: true });
  const sessionBytes = files.reduce((sum, file) => sum + BigInt(file.size), 0n);
  if (sessionBytes > disk.bavail * disk.bsize)
    throw new ImportError("DISK_SPACE");
  const directory = path.join(prepared, id);
  await mkdir(directory);
  const home = path.join(directory, "home");
  await mkdir(home);
  for (const file of files) {
    const destination = path.join(home, file.relative);
    containedRelative(home, destination);
    await mkdir(path.dirname(destination), { recursive: true });
    const hash = file.digest ? createHash("sha256") : undefined;
    let size = 0;
    await pipeline(
      createReadStream(file.source),
      async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > file.size) throw new ImportError("FAILED");
          hash?.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    );
    if (size !== file.size || (hash && hash.digest("hex") !== file.digest))
      throw new ImportError("FAILED");
  }
}

export async function stageDeepSeekChatImport(request) {
  const paths = await scopedPaths(request);
  await using archive = await open(paths.archivePath, "r");
  const archiveStat = await archive.stat();
  if (
    archiveStat.size !== paths.archiveStat.size ||
    archiveStat.ino !== paths.archiveStat.ino ||
    archiveStat.dev !== paths.archiveStat.dev ||
    archiveStat.nlink !== 1
  ) {
    throw new ImportError("INVALID_REQUEST");
  }
  const home = path.join(paths.stage, "source");
  const prepared = path.join(paths.stage, "prepared");
  await mkdir(prepared);
  await mkdir(home);
  const context = await createChatImportContext(home);
  try {
    const workspace = await context.workspaceRegistry.create(paths.workspace);
    const outcome = await submitArchive(
      context,
      workspace,
      archive,
      archiveStat.size,
    );
    if (
      outcome?.workspaceId !== workspace.id ||
      typeof outcome.workspacePath !== "string" ||
      !samePath(outcome.workspacePath, workspace.path) ||
      !Array.isArray(outcome.sessionIds) ||
      outcome.sessionIds.length > limits.maxSessions ||
      !Array.isArray(outcome.skipped) ||
      !Number.isSafeInteger(outcome.omittedByLimit) ||
      outcome.omittedByLimit < 0
    ) {
      throw new ImportError("FAILED");
    }
    const ids = new Set();
    const sessions = [];
    for (const id of outcome.sessionIds) {
      if (
        typeof id !== "string" ||
        id.length !== 36 ||
        !uuid.test(id) ||
        ids.has(id)
      )
        throw new ImportError("FAILED");
      ids.add(id);
      const { session, files } = await describeSession(
        context,
        home,
        id,
        workspace,
      );
      await stageFiles(prepared, id, files);
      sessions.push(session);
    }
    return {
      sessions,
      skippedCount: outcome.skipped.length + outcome.omittedByLimit,
    };
  } finally {
    await context.fiber.dispose();
  }
}

if (import.meta.main) {
  try {
    const manifest = JSON.stringify(
      await stageDeepSeekChatImport(await readRequest()),
    );
    if (Buffer.byteLength(manifest, "utf8") > maxManifestBytes)
      throw new ImportError("FAILED");
    process.stdout.write(`${marker}${manifest}\n`);
  } catch (error) {
    const reason =
      error instanceof ImportError
        ? error.reason
        : error?.code === "ENOSPC"
          ? "DISK_SPACE"
          : "FAILED";
    process.stderr.write(`${errorPrefix}${reason}\n`);
    process.exitCode = reason === "INVALID_REQUEST" ? 2 : 1;
  }
}

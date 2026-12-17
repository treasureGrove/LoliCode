import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import Translator from "@deepseek-ai/dsh-experimental-translator";

const maxInputBytes = 32 * 1024;
const maxTextChars = 4_000;
const targetLanguages = new Set(["zh-CN", "zh-TW", "en", "ja"]);
const providers = new Set(["bing", "google"]);
const requestKeys = new Set([
  "text",
  "targetLanguage",
  "provider",
  "sessionId",
  "sessionsDirectory",
]);
const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const invalidRequest = "LOLICODE_TRANSLATION_INVALID_REQUEST";

async function readRequest() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxInputBytes) throw new Error(invalidRequest);
    chunks.push(chunk);
  }
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, size),
    );
    return JSON.parse(json);
  } catch {
    throw new Error(invalidRequest);
  }
}

async function storageEntry(location) {
  try {
    return await lstat(location);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function requireUnredirectedPath(location) {
  if (
    path.relative(
      path.toNamespacedPath(location),
      path.toNamespacedPath(await realpath(location)),
    )
  ) {
    throw new Error(invalidRequest);
  }
}

async function requireRegularLog(location, stats) {
  if (!stats.isFile() || stats.nlink !== 1) throw new Error(invalidRequest);
  await requireUnredirectedPath(location);
}

async function canReadScopedHistory(root, sessionId) {
  const [
    { parseSessionFormatLogFilename, sessionFormatLogFilename },
    { SESSION_FORMAT_VERSION },
  ] = await Promise.all([
    import("@deepseek-ai/dsh-session-format"),
    import("@deepseek-ai/dsh-session"),
  ]);
  const currentLog = `${sessionFormatLogFilename(SESSION_FORMAT_VERSION)}.zstd`;
  if (!(await lstat(root)).isDirectory()) throw new Error(invalidRequest);
  await requireUnredirectedPath(root);

  // The desktop supplies a verified private store. Validate the paths the
  // pinned JSONL backend can open for this exact session before mounting it.
  let flatLayout = false;
  let foundGeneration = false;
  let foundCurrent = false;
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDirectory = path.join(root, project.name);
    await requireUnredirectedPath(projectDirectory);
    for (const suffix of [".jsonl", ".jsonl.zstd"]) {
      const legacyLog = path.join(projectDirectory, sessionId + suffix);
      const legacyEntry = await storageEntry(legacyLog);
      if (!legacyEntry) continue;
      await requireRegularLog(legacyLog, legacyEntry);
      flatLayout = true;
    }
    const session = path.join(projectDirectory, sessionId);
    const entry = await storageEntry(session);
    if (!entry) continue;
    if (!entry.isDirectory()) throw new Error(invalidRequest);
    await requireUnredirectedPath(session);

    for (const filename of await readdir(session)) {
      const version = parseSessionFormatLogFilename(
        filename.replace(/\.zstd$/u, ""),
      );
      if (version === undefined) continue;
      const log = path.join(session, filename);
      await requireRegularLog(log, await lstat(log));
      foundGeneration = true;
      foundCurrent ||= filename === currentLog;
    }
  }
  // The pin rejects flat logs. Its migration of historical-only generations
  // may inspect related sessions, so those stores retain stateless translation.
  return !flatLayout && (!foundGeneration || foundCurrent);
}

// Endpoint overrides are available to tests through this module, never stdin.
export async function translateReasoning(
  request,
  { bingEndpoint, googleEndpoint } = {},
) {
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    !Object.keys(request).every((key) => requestKeys.has(key)) ||
    typeof request.text !== "string" ||
    request.text.length > maxTextChars ||
    !request.text.trim() ||
    !targetLanguages.has(request.targetLanguage)
  ) {
    throw new Error(invalidRequest);
  }

  const { text, targetLanguage } = request;
  const provider = Object.hasOwn(request, "provider")
    ? request.provider
    : "bing";
  if (!providers.has(provider)) throw new Error(invalidRequest);

  const { sessionId, sessionsDirectory } = request;
  const hasSession = Object.hasOwn(request, "sessionId");
  if (
    hasSession !== Object.hasOwn(request, "sessionsDirectory") ||
    (hasSession &&
      (typeof sessionId !== "string" ||
        sessionId.length !== 36 ||
        !sessionIdPattern.test(sessionId) ||
        typeof sessionsDirectory !== "string" ||
        !path.isAbsolute(sessionsDirectory) ||
        sessionsDirectory.includes("\0")))
  ) {
    throw new Error(invalidRequest);
  }

  const root = hasSession ? path.resolve(sessionsDirectory) : undefined;
  const readHistory =
    root !== undefined && (await canReadScopedHistory(root, sessionId));
  const context = new Context();
  try {
    if (readHistory) {
      const persistence = await import(
        "@deepseek-ai/dsh-session-persistence-jsonl"
      );
      await context.plugin(persistence, { root, compression: "zstd" }).await();
    }
    await context
      .plugin(Translator, Translator.Config({ bingEndpoint, googleEndpoint }))
      .await();
    const { translator } = context;
    const fragment = { text, targetLanguage, provider };
    if (readHistory) {
      try {
        // A persistence-only context can read a saved result but cannot claim
        // the live Session needed for a write or a new provider request.
        return await translator.translate(
          translator.resolve({ ...fragment, sessionId }),
        );
      } catch (error) {
        if (
          error?.code !== "TRANSLATION_SESSION_INACTIVE" &&
          error?.code !== "TRANSLATION_SESSION_REQUIRED"
        )
          throw error;
      }
    }
    return await translator.translate(translator.resolve(fragment));
  } finally {
    await context.fiber.dispose();
  }
}

if (import.meta.main) {
  try {
    const result = await translateReasoning(await readRequest());
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const invalid = error?.message === invalidRequest;
    process.stderr.write(
      `${invalid ? invalidRequest : "LOLICODE_TRANSLATION_FAILED"}\n`,
    );
    process.exitCode = invalid ? 2 : 1;
  }
}

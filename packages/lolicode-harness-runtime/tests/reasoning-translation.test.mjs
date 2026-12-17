import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importRuntime, runtimeModuleUrl } from "./runtime-fixture.mjs";

const { translateReasoning } = await importRuntime(
  "./host-reasoning-translation.mjs",
);
const fixtureSession = "0eb4ac17-084d-4bbb-a84d-ab47dcc3fdc6";

async function translationFixture(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      method: request.method,
      url: request.url,
      body: Buffer.concat(chunks).toString("utf8"),
      contentType: request.headers["content-type"],
      cookie: request.headers.cookie,
      authorization: request.headers.authorization,
    });
    if (request.url === "/unavailable") {
      response.writeHead(503).end();
    } else {
      const result =
        request.url === "/google"
          ? [[["範例文件。", "Sample file."]], null, "en"]
          : [{ translations: [{ text: "範例文件。" }] }];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(result));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  return { requests, origin: `http://127.0.0.1:${server.address().port}` };
}

async function historyFixture(t) {
  const tempDirectory = await realpath(os.tmpdir());
  const directory = await mkdtemp(
    path.join(tempDirectory, "lolicode-reasoning-test-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function createStoredSession(
  root,
  workspace,
  sessionId,
  googleEndpoint,
  fragment,
) {
  const [{ Context }, { default: SessionStore }, persistence, { default: SessionData }, { default: Translator }] =
    await Promise.all([
      importRuntime("@deepseek-ai/cordis"),
      importRuntime("@deepseek-ai/dsh-session-store"),
      importRuntime("@deepseek-ai/dsh-session-persistence-jsonl"),
      importRuntime("@deepseek-ai/dsh-session-data-persisted"),
      importRuntime("@deepseek-ai/dsh-experimental-translator"),
    ]);
  const context = new Context();
  try {
    await context.plugin(SessionStore).await();
    await context.plugin(persistence, { root, compression: "zstd" }).await();
    await context.plugin(SessionData).await();
    const data = await context.sessionData.create(sessionId, { cwd: workspace });
    try {
      const session = context.sessions.prepare(data, { mode: "create" });
      await data.flush();
      const detach = context.sessions.enter(session);
      try {
        context.sessions.announce(session);
        session.append("session/end-seed", {});
        await context.sessions.flush(session);
        if (fragment) {
          await context
            .plugin(Translator, Translator.Config({ googleEndpoint }))
            .await();
          const { translator } = context;
          await translator.translate(
            translator.resolve({ ...fragment, sessionId }),
          );
        }
      } finally {
        detach();
      }
    } finally {
      await data.close();
    }
    return (await context.sessionPersistence.stat(sessionId)).location.path;
  } finally {
    await context.fiber.dispose();
  }
}

test("uses the pinned Bing translator when chosen or omitted", async (t) => {
  const { requests, origin } = await translationFixture(t);
  const fragment = "Sample file.";
  const request = { text: fragment, targetLanguage: "zh-TW" };
  const endpoints = {
    bingEndpoint: `${origin}/bing`,
    googleEndpoint: `${origin}/google`,
  };
  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  assert.equal(
    await translateReasoning({ ...request, provider: "bing" }, endpoints),
    "範例文件。",
  );
  const bingRequest = {
    method: "POST",
    url: "/bing?to=zh-Hant&isEnterpriseClient=false",
    body: JSON.stringify([fragment]),
    contentType: "application/json",
    cookie: undefined,
    authorization: undefined,
  };
  assert.deepEqual(requests, [bingRequest, bingRequest]);
});

test("uses the pinned Google translator without falling back to Bing", async (t) => {
  const { requests, origin } = await translationFixture(t);
  const request = {
    text: "Sample file & window?",
    targetLanguage: "zh-TW",
    provider: "google",
  };
  const endpoints = {
    googleEndpoint: `${origin}/google`,
    bingEndpoint: `${origin}/bing`,
  };
  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  await assert.rejects(
    translateReasoning(request, {
      ...endpoints,
      googleEndpoint: `${origin}/unavailable`,
    }),
    { code: "TRANSLATION_HTTP_ERROR" },
  );
  assert.deepEqual(
    requests,
    ["/google", "/unavailable"].map((url) => ({
      method: "POST",
      url,
      body: "client=gtx&sl=auto&tl=zh-TW&dt=t&q=Sample+file+%26+window%3F",
      contentType: "application/x-www-form-urlencoded",
      cookie: undefined,
      authorization: undefined,
    })),
  );
});

test("reads exact saved translations and keeps cold misses stateless", async (t) => {
  const { origin, requests } = await translationFixture(t);
  const workspace = await historyFixture(t);
  const sessionsDirectory = path.join(workspace, "sessions");
  const otherDirectory = path.join(workspace, "other-sessions");
  const googleEndpoint = `${origin}/google`;
  const endpoints = { googleEndpoint, bingEndpoint: `${origin}/bing` };
  const fragment = {
    text: "Sample file.",
    targetLanguage: "zh-TW",
    provider: "google",
  };
  const request = { ...fragment, sessionId: fixtureSession, sessionsDirectory };
  const otherSession = "329d106d-6f82-46af-8f82-8cd201ef85a8";
  const log = await createStoredSession(
    sessionsDirectory,
    workspace,
    fixtureSession,
    googleEndpoint,
    fragment,
  );
  const otherLog = await createStoredSession(
    otherDirectory,
    workspace,
    fixtureSession,
    googleEndpoint,
  );
  const before = await readFile(log);
  const otherBefore = await readFile(otherLog);
  // Older generations alongside the current artifact must not shadow its result.
  const previous = path.join(path.dirname(log), "session.v3.jsonl.zstd");
  await writeFile(previous, "older synthetic generation");

  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  assert.equal(
    await translateReasoning(
      {
        ...request,
        sessionsDirectory: path.toNamespacedPath(sessionsDirectory),
      },
      endpoints,
    ),
    "範例文件。",
  );
  assert.equal(
    requests.length,
    1,
    "only the official fixture writer dispatched a request",
  );

  for (const overrides of [
    { targetLanguage: "zh-CN" },
    { provider: "bing" },
    { text: "New fragment" },
    { sessionId: otherSession },
    { sessionsDirectory: otherDirectory },
  ]) {
    const beforeMiss = requests.length;
    assert.equal(
      await translateReasoning({ ...request, ...overrides }, endpoints),
      "範例文件。",
    );
    assert.equal(requests.length, beforeMiss + 1);
  }
  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  assert.equal(requests.length, 6);
  assert.deepEqual(await readFile(log), before);
  assert.deepEqual(await readFile(otherLog), otherBefore);
});

test("keeps flat and historical-only stores on stateless translation", async (t) => {
  const { origin, requests } = await translationFixture(t);
  const workspace = await historyFixture(t);
  const root = path.join(workspace, "sessions");
  const project = path.join(root, "_no-cwd");
  const request = {
    text: "Sample file.",
    targetLanguage: "zh-TW",
    provider: "google",
    sessionId: fixtureSession,
    sessionsDirectory: root,
  };
  const endpoints = { googleEndpoint: `${origin}/google` };
  await mkdir(project, { recursive: true });
  const flat = path.join(project, `${fixtureSession}.jsonl.zstd`);
  await writeFile(flat, "isolated flat-layout placeholder");
  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  assert.equal(
    await readFile(flat, "utf8"),
    "isolated flat-layout placeholder",
  );
  await rm(flat);

  const oldSession = path.join(project, fixtureSession);
  await mkdir(oldSession);
  const oldGeneration = path.join(oldSession, "session.v3.jsonl.zstd");
  await writeFile(oldGeneration, "isolated historical placeholder");
  assert.equal(await translateReasoning(request, endpoints), "範例文件。");
  assert.equal(
    await readFile(oldGeneration, "utf8"),
    "isolated historical placeholder",
  );
  assert.equal(requests.length, 2);
});

test("rejects redirected history roots, sessions, and log files before translating", async (t) => {
  const { origin, requests } = await translationFixture(t);
  const workspace = await historyFixture(t);
  const sessionsDirectory = path.join(workspace, "sessions");
  const endpoint = `${origin}/google`;
  const fragment = {
    text: "Sample file.",
    targetLanguage: "zh-TW",
    provider: "google",
  };
  const request = { ...fragment, sessionId: fixtureSession, sessionsDirectory };
  const log = await createStoredSession(
    sessionsDirectory,
    workspace,
    fixtureSession,
    endpoint,
    fragment,
  );
  const targetSession = path.dirname(log);
  const junction = process.platform === "win32" ? "junction" : "dir";
  const redirectRoot = path.join(workspace, "redirected-root");
  await symlink(sessionsDirectory, redirectRoot, junction);

  const redirectSessionRoot = path.join(workspace, "redirected-session-root");
  const redirectProject = path.join(
    redirectSessionRoot,
    path.basename(path.dirname(targetSession)),
  );
  await mkdir(redirectProject, { recursive: true });
  await symlink(
    targetSession,
    path.join(redirectProject, fixtureSession),
    junction,
  );

  const redirectLogRoot = path.join(workspace, "redirected-log-root");
  const redirectLogSession = path.join(
    redirectLogRoot,
    path.basename(path.dirname(targetSession)),
    fixtureSession,
  );
  await mkdir(redirectLogSession, { recursive: true });
  await link(log, path.join(redirectLogSession, path.basename(log)));

  for (const root of [redirectRoot, redirectSessionRoot, redirectLogRoot]) {
    await assert.rejects(
      translateReasoning(
        { ...request, sessionsDirectory: root },
        {
          googleEndpoint: endpoint,
        },
      ),
      { message: "LOLICODE_TRANSLATION_INVALID_REQUEST" },
    );
  }
  assert.equal(requests.length, 1);
});

test("rejects invalid requests with a fixed diagnostic and no stdout", () => {
  const entry = fileURLToPath(
    runtimeModuleUrl("./host-reasoning-translation.mjs"),
  );
  const fragment = { text: "Sample.", targetLanguage: "en" };
  for (const input of [
    "{not-json",
    " ".repeat(32 * 1024 + 1),
    JSON.stringify({ text: "x".repeat(4_001), targetLanguage: "zh-CN" }),
    JSON.stringify({ text: " ", targetLanguage: "zh-CN" }),
    JSON.stringify({ text: "Sample.", targetLanguage: "unlisted" }),
    JSON.stringify({ ...fragment, sessionId: fixtureSession }),
    JSON.stringify({ ...fragment, sessionsDirectory: os.tmpdir() }),
    JSON.stringify({
      ...fragment,
      sessionId: "lc:" + fixtureSession,
      sessionsDirectory: os.tmpdir(),
    }),
    JSON.stringify({
      ...fragment,
      sessionId: fixtureSession + "\n",
      sessionsDirectory: os.tmpdir(),
    }),
    JSON.stringify({
      ...fragment,
      sessionId: fixtureSession,
      sessionsDirectory: "relative",
    }),
    JSON.stringify({ text: "Sample.", targetLanguage: "en", provider: null }),
    JSON.stringify({
      text: "Sample.",
      targetLanguage: "en",
      provider: "Google",
    }),
    JSON.stringify({
      text: "Sample.",
      targetLanguage: "en",
      provider: "deepseek-flash",
    }),
    JSON.stringify({
      text: "Sample.",
      targetLanguage: "en",
      provider: "google",
      googleEndpoint: "http://127.0.0.1/",
    }),
  ]) {
    const result = spawnSync(process.execPath, [entry], {
      encoding: "utf8",
      input,
      timeout: 10_000,
      windowsHide: true,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "LOLICODE_TRANSLATION_INVALID_REQUEST\n");
  }
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importRuntime, runtimeModuleUrl } from "./runtime-fixture.mjs";

const [{ strToU8, zipSync }, { createChatImportContext }] = await Promise.all([
  importRuntime("fflate"),
  importRuntime("./host-deepseek-chat-import.mjs"),
]);
const entry = fileURLToPath(
  runtimeModuleUrl("./host-deepseek-chat-import.mjs"),
);
const imageEntry = fileURLToPath(runtimeModuleUrl("./host-session-native.mjs"));
const stamp = "2026-11-12T02:00:00.000Z";
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAK0lEQVR4nGNkaGCgCmCijjEMowYRAUYDmzAYDSPCYDSMCIPRMCIMBl8YAQAWVACw3XqkiQAAAABJRU5ErkJggg==",
  "base64",
);
const imageName = "fixture-pixel.png";
const imagePath = "chat_sessions/with-pixel_files/" + imageName;
const specs = [
  {
    id: "with-pixel",
    title: "图片验收会话",
    question: "Synthetic picture prompt",
    answer: "Synthetic picture reply",
  },
  {
    id: "text",
    title: "Isolated text fixture",
    question: "Synthetic text prompt",
    answer: "Synthetic text reply",
  },
  { id: "missing", title: "Missing file fixture" },
];

function archive(version = 3, { legacy = false } = {}) {
  const json = (value) => strToU8(JSON.stringify(value));
  const entries = {
    "manifest.json": json({ export_format_version: version }),
    "chat_session_index.json": json(
      specs.map(({ id, title }) => ({
        id,
        title,
        pinned: false,
        inserted_at: stamp,
        updated_at: stamp,
        message_count: 2,
      })),
    ),
    [imagePath]: new Uint8Array(image),
    "unowned.txt": strToU8("This entry belongs to no imported session"),
  };
  for (const { id, title, question, answer } of specs.slice(0, 2)) {
    const fragments = [{ type: "REQUEST", content: question }];
    if (id === "with-pixel")
      fragments.push({
        type: "FILE",
        files: [
          {
            id: "pixel",
            file_name: imageName,
            ...(legacy ? {} : { file_size: image.length }),
            is_image: true,
            export_path: imagePath,
          },
        ],
      });
    entries[`chat_sessions/${id}.json`] = json({
      id,
      title,
      ...(legacy ? {} : { current_message_id: 2 }),
      inserted_at: stamp,
      messages: [
        {
          id: 1,
          parent_id: null,
          role: "USER",
          status: "FINISHED",
          inserted_at: stamp,
          fragments,
        },
        {
          id: 2,
          parent_id: 1,
          role: "ASSISTANT",
          status: "FINISHED",
          inserted_at: stamp,
          fragments: [{ type: "RESPONSE", content: answer }],
        },
      ],
    });
  }
  return zipSync(entries);
}

async function fixture(t, bytes = archive()) {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(
    path.join(parent, "lolicode-deepseek-import-"),
  );
  t.after(async () => {
    assert.equal(path.dirname(await realpath(directory)), parent);
    assert.ok(path.basename(directory).startsWith("lolicode-deepseek-import-"));
    await rm(directory, { recursive: true, force: true });
  });
  const stageDirectory = path.join(directory, "stage");
  const projectPath = path.join(directory, "测试工作区");
  await Promise.all([mkdir(stageDirectory), mkdir(projectPath)]);
  const archivePath = path.join(stageDirectory, "archive.zip");
  await writeFile(archivePath, bytes);
  return { archivePath, stageDirectory, projectPath };
}

async function run(request, cli = entry, args = []) {
  const child = spawn(process.execPath, [cli, ...args], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(path|systemroot|systemdrive|windir|temp|tmp|tmpdir)$/i.test(name),
      ),
    ),
  });
  const closed = once(child, "close");
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(JSON.stringify(request));
  const [code] = await closed;
  return { code, stdout, stderr };
}

test(
  "stages official DeepSeek ZIP journals and only their owned image blobs",
  { timeout: 45_000 },
  async (t) => {
    const request = await fixture(t);
    const archiveBytes = await readFile(request.archivePath);
    const result = await run({
      archivePath: path.toNamespacedPath(request.archivePath),
      stageDirectory: path.toNamespacedPath(request.stageDirectory),
      projectPath: path.toNamespacedPath(request.projectPath),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    const match = /^LOLICODE_DSH_IMPORT_RESULT (\{.*\})\n$/u.exec(
      result.stdout,
    );
    assert.ok(match, result.stdout);
    const { sessions, skippedCount } = JSON.parse(match[1]);
    assert.equal(skippedCount, 1);
    assert.equal(sessions.length, 2);
    assert.deepEqual(
      new Set(sessions.map(({ title }) => title)),
      new Set(specs.slice(0, 2).map(({ title }) => title)),
    );
    const prepared = path.join(request.stageDirectory, "prepared");
    assert.deepEqual(
      (await readdir(prepared)).sort(),
      sessions.map(({ id }) => id).sort(),
    );
    assert.deepEqual(await readFile(request.archivePath), archiveBytes);
    assert.deepEqual(await readdir(request.projectPath), []);

    const [{ Context }, persistence] = await Promise.all([
      importRuntime("@deepseek-ai/cordis"),
      importRuntime("@deepseek-ai/dsh-session-persistence-jsonl"),
    ]);
    for (const item of sessions) {
      assert.equal(item.createdAt, Date.parse(stamp));
      assert.equal(item.updatedAt, Date.parse(stamp));
      const spec = specs.find(({ title }) => title === item.title);
      const root = path.join(prepared, item.id, "home");
      assert.deepEqual(
        (await readdir(root)).sort(),
        spec.id === "with-pixel" ? ["attachments", "sessions"] : ["sessions"],
      );
      const ctx = new Context();
      try {
        await ctx
          .plugin(persistence, {
            root: path.join(root, "sessions"),
            compression: "zstd",
          })
          .await();
        await using handle = await ctx.sessionPersistence.open(item.id, "read");
        assert.equal(handle.header.cwd, request.projectPath);
        const { events } = await handle.read();
        const content = JSON.stringify(events);
        assert.ok(
          content.includes(spec.question) && content.includes(spec.answer),
        );
        const foreign = specs.find(
          (other) => other.question && other.id !== spec.id,
        );
        assert.ok(!content.includes(foreign.question));
        for (const other of sessions.filter(({ id }) => id !== item.id)) {
          assert.equal(await ctx.sessionPersistence.stat(other.id), undefined);
        }
        const imageBlocks = events
          .filter(({ type }) => type === "user/message")
          .flatMap(({ data }) =>
            data.content.filter(({ type }) => type === "image"),
          );
        assert.equal(imageBlocks.length, spec.id === "with-pixel" ? 1 : 0);
        if (imageBlocks.length) {
          const ref = imageBlocks[0].attachment;
          const digest = ref.attachmentId.slice(7);
          const object = path.join(
            "attachments",
            "v1",
            "objects",
            digest.slice(0, 2),
            digest,
          );
          assert.equal(ref.name, imageName);
          assert.equal(ref.mediaType, "image/png");
          assert.deepEqual(await readFile(path.join(root, object)), image);
          const stagedFiles = (
            await readdir(root, { recursive: true, withFileTypes: true })
          )
            .filter((entry) => entry.isFile())
            .map((entry) =>
              path.relative(root, path.join(entry.parentPath, entry.name)),
            );
          assert.equal(stagedFiles.length, 2);
          assert.ok(stagedFiles.includes(object));

          // The preview opens the already committed journal through the
          // bundled runtime in a new process, without consulting the importer.
          const event = events.find(({ type }) => type === "user/message");
          const selector = { eventSeq: String(event.seq), blockIndex: event.data.content.indexOf(imageBlocks[0]) };
          const preview = async (selection, {
            sessionId = item.id, sessionRoot = root, projectPath = request.projectPath,
            expectNoScratch = false,
          } = {}) => {
            const scratch = await mkdtemp(path.join(path.dirname(request.stageDirectory), "preview-"));
            const result = await run(undefined, imageEntry, ["--read-session-native-image", path.join(sessionRoot, "sessions"),
              sessionId, JSON.stringify(selection), scratch, projectPath]);
            if (expectNoScratch) assert.deepEqual(await readdir(scratch), []);
            return result;
          };
          const result = await preview(selector);
          assert.equal(result.code, 0, result.stderr);
          assert.equal(result.stderr, "");
          assert.deepEqual(JSON.parse(result.stdout), { mediaType: "image/png", data: image.toString("base64") });
          const unavailable = { code: 1, stdout: "", stderr: "LOLICODE_SESSION_NATIVE_IMAGE_UNAVAILABLE\n" };
          assert.deepEqual(await preview({ ...selector, eventSeq: `0${selector.eventSeq}` }), unavailable);
          assert.deepEqual(await preview({ ...selector, blockIndex: event.data.content.length }), unavailable);
          assert.deepEqual(await preview({ ...selector, attachmentId: ref.attachmentId }), unavailable);
          assert.deepEqual(await preview(selector, { projectPath: path.dirname(request.projectPath) }), unavailable);
          const other = sessions.find(({ id }) => id !== item.id);
          assert.deepEqual(await preview(selector, { sessionRoot: path.join(prepared, other.id, "home") }), unavailable);

          const blob = path.join(root, object);
          const alias = path.join(path.dirname(request.stageDirectory), "linked-pixel.png");
          await link(blob, alias);
          try {
            assert.deepEqual(await preview(selector), unavailable);
          } finally {
            await rm(alias);
          }
          const corrupt = Buffer.from(image);
          corrupt[corrupt.length - 1] ^= 1;
          await writeFile(blob, corrupt);
          try {
            assert.deepEqual(await preview(selector), unavailable);
          } finally {
            await writeFile(blob, image);
          }
          const journalPath = path.join(root, stagedFiles.find((file) => file !== object));
          const flat = path.join(path.dirname(path.dirname(journalPath)), `${item.id}.jsonl`);
          await link(journalPath, flat);
          try {
            assert.deepEqual(await preview(selector, { expectNoScratch: true }), unavailable);
          } finally {
            await rm(flat);
          }
          const oversize = { ...ref, width: 4096, height: 4096 };
          const forgedSeq = events.at(-1).seq + 1;
          {
            await using writer = await ctx.sessionPersistence.open(item.id, "write");
            await writer.append([{ ...event, seq: forgedSeq, data: {
              ...event.data,
              content: [{ type: "image", attachment: oversize }],
            } }]);
            await writer.flush();
          }
          assert.deepEqual(await preview({ eventSeq: String(forgedSeq), blockIndex: 0 }, { expectNoScratch: true }), unavailable);
        }
      } finally {
        await ctx.fiber.dispose();
      }
    }
  },
);

test("requires the official owner route and disposes temporary Agents without a model adapter", async (t) => {
  const request = await fixture(t);
  const staging = path.join(request.stageDirectory, "owner-check");
  await mkdir(staging);
  const ctx = await createChatImportContext(staging);
  try {
    for (const name of ["webServer", "deepseekAccount"]) {
      assert.equal(ctx.get(name), undefined);
    }
    assert.deepEqual(ctx.llm.listProviders(), []);
    assert.deepEqual(ctx.agents.list(), []);
    assert.deepEqual(ctx.sessions.list(), []);
    const workspace = await ctx.workspaceRegistry.create(request.projectPath);
    const handler = ctx.connection.createSharedFetchHandler("/api");
    const url = new URL("http://127.0.0.1/api/deepseek-chat-import/archive");
    url.searchParams.set("workspaceId", workspace.id);
    assert.equal(handler.requestBodyMode({ method: "POST", url }), "streaming");
    const guest = ctx.connection.createPeer({
      principal: { kind: "fixture-guest" },
      interactions: "none",
    });
    try {
      const response = await handler.fetch(
        new Request(url, {
          method: "POST",
          body: archive(),
          headers: { "content-type": "application/octet-stream" },
        }),
        guest,
      );
      assert.equal(response.status, 403);
      await response.body?.cancel();
      assert.deepEqual(await ctx.sessionPersistence.list(), []);
    } finally {
      await guest.dispose();
    }

    const created = [];
    const disposed = [];
    ctx.on("agent/created", ({ agent }) => { created.push(agent.id); });
    ctx.on("agent/disposed", ({ agent }) => { disposed.push(agent.id); });
    const owner = ctx.connection.createPeer({
      principal: { kind: "owner" },
      interactions: "none",
    });
    try {
      const response = await handler.fetch(
        new Request(url, {
          method: "POST",
          body: archive(3, { legacy: true }),
          headers: { "content-type": "application/octet-stream" },
        }),
        owner,
      );
      assert.equal(response.status, 200);
      const rows = (await response.text()).trim().split("\n").map(JSON.parse);
      const result = rows.at(-1);
      assert.equal(result.type, "outcome");
      assert.equal(result.outcome.ok, true);
      const { sessionIds, skipped } = result.outcome.value;
      assert.equal(sessionIds.length, 2);
      assert.equal(skipped.length, 1);
      assert.deepEqual(created.sort(), [...sessionIds].sort());
      assert.deepEqual(disposed.sort(), [...sessionIds].sort());
      assert.deepEqual(ctx.agents.list(), []);
      assert.deepEqual(ctx.sessions.list(), []);
      assert.deepEqual(ctx.llm.listProviders(), []);
    } finally {
      await owner.dispose();
    }
  } finally {
    await ctx.fiber.dispose();
  }
});

test(
  "emits fixed errors and prepares no sessions when the archive format is invalid",
  { timeout: 25_000 },
  async (t) => {
    const first = await fixture(t, new Uint8Array([1, 2, 3]));
    const second = await fixture(t, archive(2));
    for (const [request, error] of [
      [first, "UNREADABLE_ARCHIVE"],
      [second, "UNSUPPORTED_VERSION"],
    ]) {
      assert.deepEqual(await run(request), {
        code: 1,
        stdout: "",
        stderr: `LOLICODE_DSH_IMPORT_${error}\n`,
      });
      assert.deepEqual(
        await readdir(path.join(request.stageDirectory, "prepared")),
        [],
      );
    }
  },
);

test(
  "rejects archive aliases, linked stages, and non-host request fields",
  { timeout: 25_000 },
  async (t) => {
    const request = await fixture(t);
    const outside = path.join(
      path.dirname(request.stageDirectory),
      "outside.zip",
    );
    await link(request.archivePath, outside);
    const invalid = {
      code: 2,
      stdout: "",
      stderr: "LOLICODE_DSH_IMPORT_INVALID_REQUEST\n",
    };
    assert.deepEqual(await run({ ...request, archivePath: outside }), invalid);
    assert.deepEqual(await run(request), invalid);
    await rm(outside);

    const linkedStage = path.join(
      path.dirname(request.stageDirectory),
      "linked",
    );
    await symlink(
      request.stageDirectory,
      linkedStage,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.deepEqual(
      await run({
        ...request,
        archivePath: path.join(linkedStage, "archive.zip"),
        stageDirectory: linkedStage,
      }),
      invalid,
    );
    assert.deepEqual(
      await run({ ...request, provider: "unexpected" }),
      invalid,
    );
    assert.deepEqual(await readdir(request.stageDirectory), ["archive.zip"]);
  },
);

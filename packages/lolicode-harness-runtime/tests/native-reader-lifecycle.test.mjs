import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { Writable } from "node:stream";
import { importRuntime } from "./runtime-fixture.mjs";

const { Context } = await importRuntime("@deepseek-ai/cordis");
const { notifyNativeSessionFrame, readNativeSession } = await importRuntime("./host-session-native.mjs");
const { prepareRuntime } = await importRuntime("./host-runtime-prepare.mjs");

test("native notifications stop adding frames when the shared SDK output is backed up", () => {
  let release;
  const output = new Writable({ write(_chunk, _encoding, callback) { release = callback; } });
  const sent = [];
  const transport = { notify: (...args) => sent.push(args) };
  const frame = { type: "event", event: { seq: 0 } };
  notifyNativeSessionFrame(transport, output, "fixture", frame);
  assert.deepEqual(sent, [["lolicode/session.native-follow", { subscriptionId: "fixture", frame }]]);
  output.write(Buffer.alloc(16 * 1024 * 1024 + 1));
  try {
    assert.throws(() => notifyNativeSessionFrame(transport, output, "fixture", frame), /NATIVE_FOLLOW_BACKLOG/);
    assert.equal(sent.length, 1);
  } finally {
    release();
    output.destroy();
  }
});

test("a failed native reader installation releases its scope and can be retried", async () => {
  // Fault injection is limited to the lifecycle boundary. The real SDK/Gateway
  // data contract is covered separately by the host-operations integration test.
  const failed = new Error("fixture connection initialization failed");
  const invoked = new Error("fixture reached the Gateway");
  let installations = 0;
  let disposed = 0;
  let peers = 0;
  const host = {
    get: () => true,
    typert: { getPackage: () => true },
    sessions: new Map([["fixture", { header: { origin: "root" } }]]),
    typertGateway: { invoke: async () => { throw invoked; } },
    plugin() {
      installations++;
      return {
        await: async () => {},
        dispose: async () => { disposed++; },
        ctx: {
          plugin: () => ({ await: async () => {} }),
          get: () => ({ createPeer(options) {
            assert.deepEqual(options, { principal: { kind: "owner" }, interactions: "none" });
            if (++peers === 1) throw failed;
            return {};
          } }),
        },
      };
    },
  };
  host[Context.root] = host;
  const initial = await Promise.allSettled([readNativeSession(host, "fixture"), readNativeSession(host, "fixture")]);
  for (const result of initial) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, failed);
  }
  assert.equal(installations, 1);
  assert.equal(disposed, 1);
  await assert.rejects(readNativeSession(host, "fixture"), (error) => error === invoked);
  await assert.rejects(readNativeSession(host, "fixture"), (error) => error === invoked);
  assert.equal(installations, 2);
  assert.equal(peers, 2);
  assert.equal(disposed, 1);
});

test("runtime preparation shares one context promise and retries after a failed reader installation", async () => {
  const failure = new Error("fixture runtime preparation failed");
  let installations = 0;
  let peers = 0;
  let disposed = 0;
  const host = {
    get: () => true,
    typert: { getPackage: () => true },
    plugin() {
      installations++;
      return {
        await: async () => {},
        dispose: async () => { disposed++; },
        ctx: {
          plugin: () => ({ await: async () => {} }),
          get: () => ({ createPeer() {
            if (++peers === 1) throw failure;
            return {};
          } }),
        },
      };
    },
  };
  host[Context.root] = host;
  const initial = await Promise.allSettled([prepareRuntime(host), prepareRuntime(host)]);
  for (const result of initial) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason, failure);
  }
  assert.equal(installations, 1);
  assert.equal(disposed, 1);
  await Promise.all([prepareRuntime(host), prepareRuntime(host)]);
  await prepareRuntime(host);
  assert.equal(installations, 2);
  assert.equal(peers, 2);
  assert.equal(disposed, 1);
});

test("legacy directory denial leaves the session open, but unexpected SDK errors propagate", async () => {
  const { restoreLegacyDirectory } = await importRuntime("./host-legacy-directory.mjs");
  const project = path.resolve("fixture");
  const agent = { status: "idle", session: {} };
  const warnings = [];
  const fixture = {
    logger: { warn: message => warnings.push(message) },
    sessionProjections: { getProjections: () => ({ values: { lolicodeLegacyDirectory: path.join(project, "child") } }) },
    workingDirectory: { host: () => undefined, get: () => project, set: () => assert.fail("unexpected move") },
    fs: { processPathFromHostPath: value => value },
  };
  for (const code of ["EACCES", "FS_PERMISSION_DENIED", "FS_NOT_FOUND", "ENAMETOOLONG"]) {
    fixture.fs.lstat = async () => { throw Object.assign(new Error("unavailable"), { code }); };
    await restoreLegacyDirectory(fixture, agent, project);
    assert.ok(warnings.at(-1).endsWith(code));
  }
  fixture.fs.lstat = async () => { throw new Error("Unexpected SDK failure"); };
  await assert.rejects(restoreLegacyDirectory(fixture, agent, project), /Unexpected SDK failure/);
});

test("a newer host selection wins while legacy directory validation is queued", async () => {
  const { legacyDirectoryProjection, restoreLegacyDirectory } = await importRuntime("./host-legacy-directory.mjs");
  const project = path.resolve("fixture");
  const previous = path.join(project, "previous");
  const agent = { status: "idle", session: {} };
  let pending = previous;
  let check;
  const ctx = {
    sessionProjections: {
      register: async () => {},
      getProjections: () => ({ values: { lolicodeLegacyDirectory: pending } }),
    },
    fs: {
      processPathFromHostPath: value => value,
      lstat: async () => ({ type: "directory" }),
      resolve: async value => value,
      contains: () => true,
      processPath: value => value,
    },
    workingDirectory: {
      host: () => undefined,
      get: () => project,
      async set(owner, directory) {
        assert.equal(directory, previous);
        pending = null;
        await check({ agent: owner, path: directory }, () => assert.fail("overwrote a newer workspace"));
      },
    },
    on: (event, listener) => { assert.equal(event, "working-directory/access"); check = listener; },
  };
  await legacyDirectoryProjection.apply(ctx);
  await restoreLegacyDirectory(ctx, agent, project);
  assert.equal(pending, null);
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { runtimeRoot as root } from "./runtime-fixture.mjs";

const token = "daemon-fixture-token";

function sseReply(response, model, delta, finishReason) {
  const chunk = (value, reason) => ({
    id: "chatcmpl-daemon-fixture",
    object: "chat.completion.chunk",
    created: 1700000000,
    model,
    choices: [{ index: 0, delta: value, finish_reason: reason }],
  });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    chunk({ role: "assistant" }, null),
    chunk(delta, null),
    chunk({}, finishReason),
  ]) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

function createSdkClient(child, handlers = {}) {
  let stderr = "";
  let sequence = 0;
  let transportError;
  const pending = new Map();
  const notifications = [];
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const send = (value) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.on("error", (error) => {
    transportError ??= error;
    child.kill();
  });
  createInterface({ input: child.stdout }).on("line", async (line) => {
    try {
      const frame = JSON.parse(line);
      if (frame.method && frame.id !== undefined) {
        const handler = handlers[frame.method];
        if (!handler) throw new Error(`Unexpected request: ${frame.method}`);
        const result = await handler(frame.params);
        send({ id: frame.id, result });
      } else if (frame.method) {
        notifications.push(frame);
      } else if (pending.has(frame.id)) {
        const { resolve, reject } = pending.get(frame.id);
        pending.delete(frame.id);
        if (frame.error) reject(new Error(frame.error.message));
        else resolve(frame.result);
      }
    } catch (error) {
      transportError ??= error;
      child.kill();
    }
  });
  return {
    exited,
    notifications,
    request(method, params) {
      const id = ++sequence;
      const response = new Promise((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
      send({ id, method, params });
      return Promise.race([
        response,
        exited.then(({ code, signal }) => {
          throw (
            transportError ??
            new Error(`Harness exited (${signal ?? code}): ${stderr}`)
          );
        }),
      ]);
    },
  };
}

test(
  "single persistent daemon isolates cwds, hot-swaps models/policies/skills/mcp, runs concurrently, and reads cold sessions",
  { timeout: 60_000 },
  async (t) => {
    const parent = path.resolve(os.tmpdir());
    const temporary = await mkdtemp(path.join(parent, "lolicode-daemon-test-"));
    t.after(async () => {
      await rm(temporary, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    });
    const daemonHome = path.join(temporary, "daemon-home");
    const projectA = path.join(temporary, "project-a");
    const projectB = path.join(temporary, "project-b");
    const gatewayPatch = path.join(temporary, "gateway.json");
    await mkdir(daemonHome, { recursive: true });
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });
    await writeFile(path.join(projectA, "marker.txt"), "ALPHA_PROJECT_CONTENT");
    await writeFile(path.join(projectB, "marker.txt"), "BETA_PROJECT_CONTENT");

    const requests = [];
    let responder = () => ({ delta: { content: "ok" }, finish: "stop" });
    const server = createServer(async (request, response) => {
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const record = {
        model: body.model,
        sessionHeader: request.headers["x-lolicode-session-id"],
        body,
      };
      requests.push(record);
      const reply = await responder(record, requests.length);
      sseReply(response, body.model, reply.delta, reply.finish);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });

    const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    await writeFile(
      gatewayPatch,
      JSON.stringify([
        {
          id: "llm-pi-ai",
          config: {
            providers: {
              "lolicode-gateway": {
                apiKeyEnv: "DSH_LOLICODE_GATEWAY_TOKEN",
                api: "openai-completions",
                baseURL,
                compat: {
                  supportsDeveloperRole: false,
                  maxTokensField: "max_tokens",
                },
                models: [
                  {
                    id: "__lolicode_bootstrap__",
                    name: "Bootstrap",
                    input: ["text", "image"],
                  },
                ],
              },
            },
          },
        },
        { id: "session-title-llm", disabled: false },
      ]),
    );

    const cli = path.join(root, "node_modules/@deepseek-ai/dsh/lib/bin.js");
    const child = spawn(
      process.execPath,
      [
        cli,
        "--profile",
        "sdk",
        "--patch",
        path.join(root, "profile.cordis.patch.yml"),
        "--patch",
        path.join(root, "host-operations.cordis.patch.yml"),
        "--patch",
        gatewayPatch,
      ],
      {
        cwd: daemonHome,
        env: {
          ...process.env,
          DSH_HOME: daemonHome,
          DSH_TELEMETRY_DISABLED: "1",
          DSH_LOLICODE_GATEWAY_TOKEN: token,
          NO_PROXY: "127.0.0.1,localhost",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });

    const mcpCalls = [];
    const client = createSdkClient(child, {
      "approval/request": () => ({ outcome: "allowed-once" }),
      "lolicode/mcp/approve-and-call": (params) => {
        mcpCalls.push(params);
        return { content: [{ type: "text", text: `mcp:${params.toolName}:${params.sessionId}` }] };
      },
    });

    await client.request("initialize", {
      cwd: daemonHome,
      provider: "lolicode-gateway",
      model: "__lolicode_bootstrap__",
      approvalRequests: true,
      capabilities: { userQuestions: true },
    });
    await client.request("lolicode/runtime/prepare", {});

    // 1. Dynamically sync two models without restarting the daemon.
    const synced = await client.request("lolicode/daemon/sync-models", {
      baseURL,
      models: [
        { id: "model-alpha", name: "Alpha", input: ["text", "image"] },
        { id: "model-beta", name: "Beta", input: ["text", "image"] },
      ],
    });
    assert.equal(synced.synced, 2);

    // 2. Open two sessions in different project directories with distinct skills, memory, and MCP tools.
    const openA = await client.request("lolicode/daemon/open-session", {
      sessionId: "sess-alpha",
      resume: false,
      cwd: projectA,
      model: "model-alpha",
      workspace: {
        policy: "workspace",
        skills: [{ name: "alpha-skill", description: "Alpha only", content: "ALPHA_BODY" }],
        memory: "MEMORY_ALPHA",
      },
      mcpTools: [
        {
          type: "function",
          function: {
            name: "mcp_alpha_ping",
            description: "Alpha ping tool",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    assert.equal(openA.reused, false);
    assert.equal(path.resolve(openA.cwd).toLowerCase(), path.resolve(projectA).toLowerCase());

    const openB = await client.request("lolicode/daemon/open-session", {
      sessionId: "sess-beta",
      resume: false,
      cwd: projectB,
      model: "model-beta",
      workspace: {
        policy: "workspace",
        skills: [{ name: "beta-skill", description: "Beta only", content: "BETA_BODY" }],
        memory: "MEMORY_BETA",
      },
      mcpTools: [
        {
          type: "function",
          function: {
            name: "mcp_beta_ping",
            description: "Beta ping tool",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    assert.equal(openB.reused, false);
    assert.equal(path.resolve(openB.cwd).toLowerCase(), path.resolve(projectB).toLowerCase());

    // 3. Run both sessions concurrently and verify cwd/skill/memory/tool/model isolation.
    const toolRound = new Set();
    responder = (rec) => {
      const sid = rec.sessionHeader;
      const allText = JSON.stringify(rec.body.messages);
      if (allText.includes("Create a concise title for an AI coding-assistant session")) {
        return { delta: { content: "Test Session" }, finish: "stop" };
      }
      const toolNames = (rec.body.tools ?? []).map((t) => t.function.name);
      const sys = JSON.stringify(rec.body.messages.filter((m) => m.role === "system" || m.role === "developer"));
      if (sid === "lc:sess-alpha") {
        assert.ok(sys.includes("MEMORY_ALPHA"));
        assert.ok(!sys.includes("MEMORY_BETA"));
        assert.ok(toolNames.includes("mcp_alpha_ping"));
        assert.ok(!toolNames.includes("mcp_beta_ping"));
        if (!toolRound.has("alpha")) {
          toolRound.add("alpha");
          return {
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_read_a",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ file_path: "marker.txt" }) },
              }],
            },
            finish: "tool_calls",
          };
        }
        const toolResult = JSON.stringify(rec.body.messages.findLast((m) => m.role === "tool"));
        assert.ok(toolResult.includes("ALPHA_PROJECT_CONTENT"), `Expected ALPHA marker in ${toolResult}`);
        return { delta: { content: "done-alpha" }, finish: "stop" };
      }
      if (sid === "lc:sess-beta") {
        assert.ok(sys.includes("MEMORY_BETA"));
        assert.ok(!sys.includes("MEMORY_ALPHA"));
        assert.ok(toolNames.includes("mcp_beta_ping"));
        assert.ok(!toolNames.includes("mcp_alpha_ping"));
        if (!toolRound.has("beta")) {
          toolRound.add("beta");
          return {
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_read_b",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ file_path: "marker.txt" }) },
              }],
            },
            finish: "tool_calls",
          };
        }
        const toolResult = JSON.stringify(rec.body.messages.findLast((m) => m.role === "tool"));
        assert.ok(toolResult.includes("BETA_PROJECT_CONTENT"), `Expected BETA marker in ${toolResult}`);
        return { delta: { content: "done-beta" }, finish: "stop" };
      }
      throw new Error(`Unexpected session header: ${sid}`);
    };

    await Promise.all([
      client.request("session/prompt", { sessionId: "sess-alpha", contentBlocks: [{ type: "text", text: "read marker A" }] }),
      client.request("session/prompt", { sessionId: "sess-beta", contentBlocks: [{ type: "text", text: "read marker B" }] }),
    ]);
    await Promise.all([
      client.request("session/wait", { sessionId: "sess-alpha" }),
      client.request("session/wait", { sessionId: "sess-beta" }),
    ]);

    // 4. Hot-switch model and switch session A to plan mode in-place (no restart).
    const beforeCount = requests.length;
    const reopenA = await client.request("lolicode/daemon/open-session", {
      sessionId: "sess-alpha",
      resume: true,
      cwd: projectA,
      model: "model-beta",
      workspace: {
        policy: "plan",
        skills: [{ name: "alpha-skill", description: "Alpha only", content: "ALPHA_BODY" }],
        memory: "MEMORY_ALPHA_UPDATED",
      },
      mcpTools: [],
    });
    assert.equal(reopenA.reused, true);
    let planAttempted = false;
    responder = (rec) => {
      const allText = JSON.stringify(rec.body.messages);
      if (allText.includes("Create a concise title for an AI coding-assistant session")) {
        return { delta: { content: "Test Session" }, finish: "stop" };
      }
      assert.equal(rec.sessionHeader, "lc:sess-alpha");
      assert.equal(rec.model, "model-beta");
      assert.ok(allText.includes("MEMORY_ALPHA_UPDATED"), `Expected MEMORY_ALPHA_UPDATED in ${allText.slice(-1200)}`);
      const toolNames = (rec.body.tools ?? []).map((t) => t.function.name);
      assert.ok(!toolNames.includes("mcp_alpha_ping"));
      if (!planAttempted) {
        planAttempted = true;
        return {
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_write_blocked",
              type: "function",
              function: { name: "write", arguments: JSON.stringify({ file_path: "should-not-exist.txt", content: "no" }) },
            }],
          },
          finish: "tool_calls",
        };
      }
      const toolResult = JSON.stringify(rec.body.messages.findLast((m) => m.role === "tool"));
      assert.ok(toolResult.includes("Plan mode allows read-only tools"), `Expected plan guard in ${toolResult}`);
      return { delta: { content: "plan-ok" }, finish: "stop" };
    };
    await client.request("session/prompt", { sessionId: "sess-alpha", contentBlocks: [{ type: "text", text: "try write" }] });
    await client.request("session/wait", { sessionId: "sess-alpha" });
    assert.ok(requests.length > beforeCount);

    // 5. Park and close session A, then read its cold native history & markdown inside the SAME running daemon!
    const parkedA = await client.request("lolicode/daemon/park-session", { sessionId: "sess-alpha" });
    assert.equal(parkedA.parked, true);
    const closedA = await client.request("lolicode/daemon/close-session", { sessionId: "sess-alpha" });
    assert.equal(closedA.closed, true);

    const nativePage = await client.request("lolicode/daemon/read-native", {
      sessionId: "sess-alpha",
      maxMessages: 20,
    });
    assert.ok(nativePage.page);
    assert.ok(nativePage.projections);
    const markdown = await client.request("lolicode/daemon/read-markdown", {
      sessionId: "sess-alpha",
    });
    assert.equal(typeof markdown, "string");
    assert.ok(markdown.includes("read marker A"));

    await client.request("shutdown", {});
    const exit = await client.exited;
    assert.equal(exit.code, 0);
  },
);

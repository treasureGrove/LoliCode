// Test-only IPC access to real official Host services. Never loaded by production.
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { Session } from "@deepseek-ai/dsh-session-store";

export const name = "lolicode-session-controller-probe";
export const inject = ["sessionController", "sessionProjections", "sessionQuery", "sessionPersistence", "sessionData", "sessions", "agents"];

export function apply(ctx) {
  if (!process.send || !process.env.LOLICODE_SESSION_REUSE_PROBE) {
    throw new Error("The session controller probe requires an isolated IPC child");
  }
  const sessionId = "session-controller-reuse-fixture";
  const address = { kind: "session", sessionId };

  async function operation(method) {
    if (method === "seed") {
      const seed = await ctx.sessionData.create(sessionId, { cwd: process.cwd() });
      try {
        const session = Session.fromData(seed, { mode: "create" });
        for (const turn of [1, 2, 3]) {
          session.append("turn/start", { turn });
          session.append("user/message", createUserMessage({
            content: [{ type: "text", text: `Fixture turn ${turn}` }],
            source: { kind: "user", rpcId: `fixture-${turn}` },
          }), { surfaceOp: "append" });
          session.append("step/start", { turn, step: 1 });
          session.append("step/end", { turn, step: 1 });
          session.append("turn/end", { turn, reason: { kind: turn === 3 ? "max-tokens" : "completed" } });
        }
        session.append("session/end-seed", {});
        await seed.flush();
      } finally {
        await seed.close();
      }
      const data = await ctx.sessionData.open(sessionId, { mode: "write" });
      let detach;
      try {
        const session = ctx.sessions.prepare(data, { mode: "restore" });
        detach = ctx.sessions.enter(session);
        ctx.sessions.announce(session);
        // Keep the real session hot until shutdown, before the next process
        // reopens the identical journal without creating an Agent.
        ctx.effect(() => async () => {
          detach();
          await data.close();
        });
      } catch (error) {
        detach?.();
        await data.close();
        throw error;
      }
      return { sessionId, path: (await ctx.sessionPersistence.stat(sessionId)).location.path };
    }
    if (method !== "read") throw new Error("Unknown probe operation");
    const signal = AbortSignal.timeout(10_000);
    const agentsBefore = ctx.agents.list().length;
    const canonical = await ctx.sessionQuery.readSession(sessionId);
    const pages = [];
    let beforeSeq;
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const page = await ctx.sessionController.events({ address, maxMessages: 1, beforeSeq }, signal);
      pages.push(page);
      if (!page.hasMore) break;
      const oldest = page.records[0]?.event.seq;
      if (!Number.isInteger(oldest) || (beforeSeq !== undefined && oldest >= beforeSeq)) {
        throw new Error("Official history paging made no progress");
      }
      beforeSeq = oldest;
    }
    if (pages.at(-1).hasMore) throw new Error("Probe page limit exceeded");
    const projections = await ctx.sessionController.projections({ sessionId }, signal);
    const state = await ctx.sessionController.state({ sessionId }, signal);
    const followAbort = new AbortController();
    const follow = ctx.sessionController.follow({ address, assistantStream: true, maxMessages: 1 }, followAbort.signal);
    let opening;
    try {
      opening = (await follow.next()).value;
    } finally {
      followAbort.abort();
      await follow.return();
    }
    return {
      canonical: canonical.events,
      pages,
      projections,
      state,
      opening,
      agentsBefore,
      agentsAfter: ctx.agents.list().length,
      httpServerStarted: ctx.get("webServer") !== undefined,
    };
  }

  const onMessage = ({ id, method } = {}) => {
    operation(method).then(
      (result) => process.send?.({ id, result }),
      (error) => process.send?.({ id, error: { message: error.message, stack: error.stack } }),
    );
  };
  ctx.effect(() => {
    process.on("message", onMessage);
    return () => { process.off("message", onMessage); };
  });
  process.send({ ready: true });
}

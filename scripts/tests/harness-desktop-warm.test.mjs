import assert from "node:assert/strict";
import { test } from "node:test";
import { warmRequestPrompt, warmSdkRetired } from "./harness-desktop-warm.mjs";

test("finds the current human marker before appended official context notices", () => {
  assert.equal(warmRequestPrompt([
    { role: "system", content: "Current working directory" },
    { role: "user", content: "HARNESS_DESKTOP_WARM_FIRST" },
    { role: "assistant", content: "Warm desktop first completed." },
    { role: "user", content: [{ type: "text", text: "HARNESS_DESKTOP_WARM_SECOND" }] },
    { role: "user", content: "Current working directory: C:/fixture/project." },
  ]), "HARNESS_DESKTOP_WARM_SECOND");
});

test("does not match a newer expected marker from a system message or an earlier turn", () => {
  const duplicate = warmRequestPrompt([
    { role: "user", content: "HARNESS_DESKTOP_WARM_FIRST" },
    { role: "system", content: "HARNESS_DESKTOP_WARM_SECOND" },
    { role: "user", content: "Directory and tool reminders" },
  ]);
  assert.equal(duplicate, "HARNESS_DESKTOP_WARM_FIRST");
  assert.notEqual(duplicate, "HARNESS_DESKTOP_WARM_SECOND");
  assert.equal(warmRequestPrompt([
    { role: "user", content: "HARNESS_DESKTOP_WARM_FIRST" },
    { role: "user", content: "HARNESS_DESKTOP_WARM_UNEXPECTED" },
  ]), "HARNESS_DESKTOP_WARM_UNEXPECTED");
  assert.equal(warmRequestPrompt([{ role: "user", content: "No fixture input" }]), undefined);
});

test("a stopped SDK must disappear even when the next idle SDK is already visible", () => {
  const sessionId = "lc:fixture";
  const old = { sessionId, pid: 31, createdAt: "2026-01-01T00:00:00Z" };
  const fresh = { sessionId, pid: 71, createdAt: "2026-01-01T00:00:05Z" };
  const sent = [{ requestId: "first" }, { requestId: "stop", hold: true }];
  const proof = { processes: [fresh], requests: ["first", "stop"],
    receipts: { first: "completed", stop: "cancelled" } };
  const retired = [`${old.pid}:${old.createdAt}`];
  const matches = overrides => warmSdkRetired({ ...proof, ...overrides }, sessionId, retired, sent);
  assert.ok(matches({ processes: [] }));
  assert.ok(matches({ processes: [fresh] }));
  assert.ok(!matches({ processes: [old] }));
  assert.ok(!matches({ processes: [old, fresh] }));
  assert.ok(!matches({ processes: [{ ...fresh, sessionId: "another" }] }));
  assert.ok(!matches({ requests: ["first", "stop", "unexpected"] }));
  assert.ok(!matches({ requests: ["stop", "first"] }));
  assert.ok(!matches({ receipts: { first: "completed", stop: "completed" } }));
  assert.ok(!matches({ receipts: { first: "failed", stop: "cancelled" } }));
  assert.ok(!warmSdkRetired(proof, sessionId, [...retired, `${fresh.pid}:${fresh.createdAt}`], sent));
});

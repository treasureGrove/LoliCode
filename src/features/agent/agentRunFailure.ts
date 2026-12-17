import type { SessionWireEvent } from "@/types/harness-session";
import hints from "./agentRunErrors.json";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Keep this aligned with harness_snapshot::turn_error_message. Native history
// may predate the snapshot descriptions. Never render the provider's message.
function describeError(value: unknown) {
  const error = record(value);
  let code =
    typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code
      : undefined;
  if (!code || code === "PI_AI_ERROR" || code === "UNKNOWN") {
    if (
      typeof error.message === "string" &&
      error.message.trim() === "Provider finish_reason: content_filter"
    )
      code = "CONTENT_FILTER";
    else if (
      typeof error.status === "number" &&
      Number.isInteger(error.status) &&
      error.status >= 400 &&
      error.status <= 599
    )
      code = "HTTP_" + error.status;
  }
  if (!code) return "本轮运行失败";
  const hint = hints.find(({ codes }) => codes.includes(code));
  return hint?.message.replace("{code}", code) ?? "本轮运行失败（" + code + "）";
}

export function nativeFailureMessage(reason: unknown): string | undefined {
  const data = record(reason);
  switch (data.kind) {
    case "error":
      return describeError(data.error);
    case "blocked":
      return "本轮请求被阻止";
    case "max-tokens":
      return "本轮达到模型输出上限";
    case "interrupted":
      return "上次任务中断，可继续会话";
  }
}

// The native journal and the snapshot arrive independently. Deduplicate only
// when the latest failed turn contains the footer's acknowledged user message.
export function latestNativeFailure(
  events: readonly SessionWireEvent[],
  userId: string | null,
  aliases: Readonly<Record<string, string>>,
) {
  if (!userId) return;
  let failure: { seq: number; message: string } | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === "turn/start") return;
    if (event.type === "turn/end") {
      if (failure) return;
      const message = nativeFailureMessage(record(event.data).reason);
      if (!message) return;
      failure = { seq: event.seq, message };
    }
    if (event.type !== "user/message" || event.surfaceOp !== "append") continue;
    const data = record(event.data);
    const source = record(data.source);
    if (source.kind !== "user") continue;
    return [data.id, source.rpcId].some(
      (id) => typeof id === "string" && (id === userId || aliases[id] === userId),
    )
      ? failure
      : undefined;
  }
}

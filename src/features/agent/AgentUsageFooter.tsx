import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useSessionUsageSummary, usageKeys } from "@/lib/query/usage";
import type { AgentUsage } from "@/types/agent";
import type { UsageSummary } from "@/types/usage";
import { AgentSessionCost } from "./AgentSessionCost";

const validCount = (value?: number): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0;
const formatCount = (value?: number) =>
  validCount(value) ? value.toLocaleString("zh-CN") : "—";
const compact = (value?: number) =>
  validCount(value)
    ? new Intl.NumberFormat("en", {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(value)
    : "—";

export function AgentUsageFooter({
  usage,
  sessionId,
  active,
}: {
  usage?: AgentUsage;
  sessionId?: string | null;
  active?: boolean;
}) {
  if (sessionId?.startsWith("lc:")) {
    return (
      <AgentLoggedUsageFooter
        key={sessionId}
        sessionId={sessionId}
        usage={usage}
        active={active}
      />
    );
  }
  return <AgentUsageMetrics usage={usage} />;
}

function AgentLoggedUsageFooter({
  sessionId,
  usage,
  active,
}: {
  sessionId: string;
  usage?: AgentUsage;
  active?: boolean;
}) {
  const queryClient = useQueryClient();
  const query = useSessionUsageSummary("lolicode", sessionId, {
    refetchInterval: active ? 5000 : 30000,
  });
  useTauriEvent("usage-log-recorded", () => {
    void queryClient.invalidateQueries({
      queryKey: usageKeys.session("lolicode", sessionId),
    });
  });
  const summary = query.data;
  const logged = summary && summary.totalRequests > 0 ? summary : undefined;
  return (
    <AgentUsageMetrics logged={logged} usage={usage} loading={query.isPending}>
      <AgentSessionCost
        summary={summary}
        isError={query.isError}
        hasRecordedCalls={Boolean(usage?.session?.modelRequests)}
      />
    </AgentUsageMetrics>
  );
}

function AgentUsageMetrics({
  usage,
  logged,
  loading,
  children,
}: {
  usage?: AgentUsage;
  logged?: UsageSummary;
  loading?: boolean;
  children?: ReactNode;
}) {
  const session = usage?.session;
  const snapshotTotal = validCount(session?.totalTokens)
    ? session.totalTokens
    : session?.tokenReportedRequests === undefined &&
        validCount(session?.inputTokens) &&
        validCount(session?.outputTokens)
      ? session.inputTokens + session.outputTokens
      : undefined;
  const recorded = session?.tokenReportedRequests ?? session?.reportedRequests;
  const pending =
    validCount(session?.modelRequests) && validCount(recorded)
      ? Math.max(0, session.modelRequests - recorded)
      : 0;
  const measured = logged && logged.realTotalTokens > 0 ? logged : undefined;
  const total = logged ? measured?.realTotalTokens : snapshotTotal;
  // Retained logs store absent cache counters as zero, so an all-zero
  // cache-read counter cannot confirm that the provider reported a miss.
  const hit = logged
    ? logged.totalCacheReadTokens > 0
      ? logged.cacheHitRate
      : undefined
    : session?.cacheHitRate;
  const requests = logged?.totalRequests ?? session?.modelRequests;
  const input = logged ? measured?.totalInputTokens : session?.inputTokens;
  const output = logged ? measured?.totalOutputTokens : session?.outputTokens;
  const cacheRead = logged
    ? measured?.totalCacheReadTokens
    : session?.cacheReadTokens;
  const cacheWrite = logged
    ? measured?.totalCacheCreationTokens
    : session?.cacheWriteTokens;
  const title = [
    validCount(total) ? `合计 ${formatCount(total)} tokens` : undefined,
    `${logged ? "新增输入" : "输入"} ${formatCount(input)} · 输出 ${formatCount(output)}`,
    `缓存读 ${formatCount(cacheRead)} · 缓存写 ${formatCount(cacheWrite)}`,
    !logged && session?.complete === false
      ? "仅包含此会话开始记录后的请求，较早历史未计入。"
      : undefined,
    !logged && pending
      ? `${pending} 次请求尚未完整回报用量；当前数值保留已收到的记录。`
      : undefined,
    logged
      ? "统计仍保留且已关联的请求日志，包含标题生成和上下文压缩。缓存命中率按已记录的缓存读除以总输入计算。"
      : "数据来自模型服务回传；未回报的用量不估填，缓存命中率仅统计有对应缓存回报的请求。",
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div className="wb-usage-footer" aria-label="本会话用量" title={title}>
      <span>
        {validCount(total)
          ? `会话用量 ${compact(total)} tokens`
          : requests
            ? "用量待上游回报"
            : loading
              ? "用量读取中…"
              : "尚未记录用量"}
      </span>
      <span aria-hidden="true">·</span>
      <span>
        缓存命中{" "}
        {typeof hit === "number" && Number.isFinite(hit) && hit >= 0 && hit <= 1
          ? `${(hit * 100).toFixed(1)}%`
          : "未回报"}
      </span>
      <span aria-hidden="true">·</span>
      <span>
        {validCount(requests)
          ? `${formatCount(requests)} ${logged ? "次请求" : "轮"}`
          : "暂无请求记录"}
      </span>
      {children}
    </div>
  );
}

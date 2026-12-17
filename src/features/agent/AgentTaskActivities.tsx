import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import type { SessionWireEvent } from "@/types/harness-session";

const modeLabels = {
  "one-shot": "单次任务",
  continuable: "可继续的子代理",
  external: "外部执行",
  unknown: "会话类型未知",
};
export type Child = {
  id: string;
  label: string;
  mode: keyof typeof modeLabels;
  time: number;
};
export const canOpen = ({ mode }: Child) =>
  mode === "one-shot" || mode === "continuable";

type Row = {
  id: string;
  label: string;
  time: number;
  detail: string;
  phase: "attention" | "running" | "settled";
  child?: Child;
};

function childRow(child: Child, status?: string): Row {
  const detail = modeLabels[child.mode];
  const base = { ...child, child };
  if (status === "waiting_permission" || status === "waiting_question") {
    const reason = status === "waiting_permission" ? "等待审批" : "等待回答";
    return { ...base, phase: "attention", detail: `${reason} · ${detail}` };
  }
  if (status === "running")
    return { ...base, phase: "running", detail: `运行中 · ${detail}` };
  return { ...base, phase: "settled", detail };
}

function jobRow(
  { type, data, time }: SessionWireEvent,
  root: string,
): Row | undefined {
  if (type !== "job/registered" && type !== "job/settled") return;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const { owner, jobId, label, status, startedAt, finishedAt } = data;
  // A fork may include copied history. Ownership stays with the original session.
  if (
    typeof owner !== "string" ||
    `lc:${owner}` !== root ||
    typeof jobId !== "string" ||
    !jobId ||
    typeof label !== "string"
  )
    return;
  const base = { id: jobId, label: label.trim() || jobId };
  if (type === "job/registered")
    return {
      ...base,
      phase: "running",
      detail: "运行中",
      time: typeof startedAt === "number" ? startedAt : time,
    };
  if (status !== "completed" && status !== "failed" && status !== "killed")
    return;
  return {
    ...base,
    phase: "settled",
    detail: { completed: "已完成", failed: "失败", killed: "已停止" }[status],
    time: typeof finishedAt === "number" ? finishedAt : time,
  };
}

export function hasJobActivity(
  events: readonly SessionWireEvent[],
  root: string,
) {
  return (
    events.findLast((event) => jobRow(event, root) !== undefined) !== undefined
  );
}

function jobRows(
  events: readonly SessionWireEvent[],
  root: string,
  liveCount = 0,
) {
  const rows = new Map<string, Row>();
  for (const event of events) {
    const row = jobRow(event, root);
    if (row) rows.set(row.id, row);
  }
  // Cold history may contain registrations without a terminal event. Never
  // infer more live jobs than the host reports, or assign an ambiguous ID.
  const jobs = [...rows.values()];
  if (jobs.filter((job) => job.phase === "running").length > liveCount) {
    for (const job of jobs) {
      if (job.phase !== "running") continue;
      job.phase = "settled";
      job.detail = "未记录结果";
    }
  }
  return jobs;
}

const priority = { attention: 0, running: 1, settled: 2 };
function section(id: "subagents" | "jobs", title: string, rows: Row[]) {
  rows.sort((a, b) => priority[a.phase] - priority[b.phase] || b.time - a.time);
  const active = rows.filter((row) => row.phase !== "settled").length;
  const keep = Math.min(active, 4);
  return {
    id,
    title,
    rows,
    keep,
    hidden: rows.length - keep,
    // Harness assigns settled jobs a fold weight of zero.
    weight: (id === "jobs" ? active : rows.length) - keep,
  };
}
type Section = ReturnType<typeof section>;
type Toggles = Partial<Record<Section["id"], boolean>>;

// Harness SessionPanel / ActivitySection at 93d10e07. Only a title collapse
// removes a section from the budget. Revealing a fold never moves its peers.
function autoFolds(sections: Section[], collapsed: Toggles) {
  const visible = sections.filter((group) => !collapsed[group.id]);
  let count = visible.reduce((sum, group) => sum + group.rows.length, 0);
  const folded = new Set<Section["id"]>();
  // The lower section folds first when hidden weights tie.
  for (const group of visible.reverse().sort((a, b) => a.weight - b.weight)) {
    if (count <= 10) break;
    if (group.hidden < 2) continue;
    folded.add(group.id);
    count -= group.hidden;
  }
  return folded;
}

export function AgentTaskActivities({
  root,
  sessions,
  statuses,
  events,
  backgroundJobs,
  onSelect,
  hidden,
}: {
  root: string;
  sessions: Child[];
  statuses?: Record<string, string>;
  events: readonly SessionWireEvent[];
  backgroundJobs?: number;
  onSelect: (id: string) => void;
  hidden: boolean;
}) {
  const [collapsed, setCollapsed] = useState<Toggles>({});
  const [expanded, setExpanded] = useState<Toggles>({});
  const subagents = useMemo(
    () =>
      section(
        "subagents",
        "子代理",
        sessions.map((child) => childRow(child, statuses?.[child.id])),
      ),
    [sessions, statuses],
  );
  const jobs = useMemo(
    () => section("jobs", "后台任务", jobRows(events, root, backgroundJobs)),
    [events, root, backgroundJobs],
  );
  if (hidden) return null;
  const groups = [subagents, jobs].filter((group) => group.rows.length);
  const folded = autoFolds(groups, collapsed);
  return groups.map(({ id, title, rows, hidden: remaining, keep }) => {
    const isOpen = !collapsed[id];
    const showAll = !folded.has(id) || expanded[id] === true;
    const HeaderIcon = isOpen ? ChevronDown : ChevronRight;
    const FoldIcon = showAll ? ChevronUp : ChevronDown;
    return (
      <section key={id} className="mb-2">
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-medium hover:bg-subtle"
          aria-expanded={isOpen}
          onClick={() => setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))}
        >
          <HeaderIcon className="size-4" aria-hidden="true" />
          {title}
          <span className="text-caption text-fg-3">{rows.length}</span>
        </button>
        {isOpen && (
          <>
            <ul aria-label={title} className="divide-y divide-border">
              {(showAll ? rows : rows.slice(0, keep)).map(
                ({ id, child, label, detail }) => {
                  const content = (
                    <>
                      <span className="min-w-0 flex-1 break-words">
                        {label}
                      </span>
                      <span className="text-caption text-fg-3">{detail}</span>
                    </>
                  );
                  return (
                    <li key={id} className="py-1">
                      {child ? (
                        <button
                          type="button"
                          disabled={!canOpen(child)}
                          onClick={() => onSelect(id)}
                          aria-label={label}
                          className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-subtle disabled:text-fg-3 disabled:hover:bg-transparent"
                        >
                          {content}
                          {canOpen(child) && (
                            <ChevronRight
                              className="size-4 shrink-0"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      ) : (
                        <div className="flex items-center gap-3 px-2 py-2">
                          {content}
                        </div>
                      )}
                    </li>
                  );
                },
              )}
            </ul>
            {folded.has(id) && (
              <button
                type="button"
                className="flex items-center gap-1 rounded-md px-2 py-1 text-caption text-fg-3 hover:bg-subtle"
                aria-label={`${showAll ? "收起" : "展开"}（${title}）`}
                aria-expanded={showAll}
                onClick={() =>
                  setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
                }
              >
                <FoldIcon className="size-4" aria-hidden="true" />
                {showAll ? "收起" : `展开其余 ${remaining} 项`}
              </button>
            )}
          </>
        )}
      </section>
    );
  });
}

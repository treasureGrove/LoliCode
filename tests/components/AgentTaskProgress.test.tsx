import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { AgentTaskProgress } from "@/features/agent/AgentTaskProgress";
import { agentApi } from "@/lib/api/agent";
import type {
  AgentNativeSessionRead,
  SessionWireEvent,
} from "@/types/harness-session";

vi.mock("@/lib/api/agent", () => ({
  agentApi: {
    readSessionNative: vi.fn(),
    watchSessionNative: vi.fn(),
    stopSessionNative: vi.fn(),
  },
}));
vi.mock("@/features/sessions/reader/SessionMarkdown", () => ({
  SessionMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const catalog = {
  kind: "sequenced",
  asOfSeq: 15,
  values: {
    subagentCatalog: [
      {
        id: "child",
        createdAt: 1,
        label: "Inspect the candidate",
        mode: "one-shot",
      },
      {
        id: "external",
        createdAt: 2,
        label: "External worker",
        mode: "external",
      },
    ],
  },
} satisfies Extract<
  AgentNativeSessionRead["projections"],
  { kind: "sequenced" }
>;
const emptyProjections = {
  kind: "sequenced",
  asOfSeq: 11,
  values: {},
} as const;
const state = {
  active: false,
  running: false,
  pendingInput: [],
  queue: null,
  cursor: 15,
};
const childRead: AgentNativeSessionRead = {
  page: {
    cursor: 4,
    hasMore: false,
    records: [
      {
        type: "event",
        event: {
          seq: 4,
          time: 5,
          type: "assistant/message",
          surfaceOp: "append",
          data: {
            turn: 1,
            step: 1,
            message: {
              id: "reply",
              role: "assistant",
              content: [{ type: "text", text: "Child transcript marker" }],
            },
          },
        },
      },
    ],
  },
  projections: null,
  state,
};
const props = {
  active: true,
  rootSessionId: "lc:root",
  projectPath: "D:/fixture",
  showProgress: false,
  progressId: "inline-progress",
  onJumpToProgress: vi.fn(),
};

function children(count: number) {
  return {
    ...catalog,
    values: {
      subagentCatalog: Array.from({ length: count }, (_, i) => ({
        id: `worker-${i}`,
        label: `Worker ${i}`,
        createdAt: i,
        mode: "one-shot",
      })),
    },
  };
}

function jobs(count: number, owner = "root"): SessionWireEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    type: "job/registered",
    seq: i + 1,
    time: i,
    data: {
      jobId: `job-${i}`,
      owner,
      label: `${owner} job ${i}`,
      kind: "shell",
      startedAt: i,
    },
  }));
}

function rows(name: string) {
  return within(screen.getByRole("list", { name })).queryAllByRole("listitem");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(agentApi.readSessionNative).mockReset();
  vi.mocked(agentApi.watchSessionNative).mockReset().mockResolvedValue(false);
  vi.mocked(agentApi.stopSessionNative).mockReset().mockResolvedValue();
});

it("preserves the inline progress shortcut when there are no child sessions", () => {
  render(
    <AgentTaskProgress
      {...props}
      showProgress
      projections={emptyProjections}
    />,
  );
  const progress = screen.getByRole("button", { name: "任务进度" });
  expect(progress).toHaveAttribute("aria-controls", "inline-progress");
  fireEvent.click(progress);
  expect(props.onJumpToProgress).toHaveBeenCalledOnce();
  expect(agentApi.readSessionNative).not.toHaveBeenCalled();
});

it("reveals a fold without re-budgeting neighboring activity sections, including during live updates", async () => {
  const user = userEvent.setup();
  const activity = { ...props, events: jobs(7), backgroundJobs: 7 };
  const view = render(
    <AgentTaskProgress {...activity} projections={children(4)} />,
  );
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(rows("后台任务")).toHaveLength(4);
  expect(rows("后台任务")[0]).toHaveTextContent("root job 6");
  expect(rows("子代理")).toHaveLength(4);
  await user.click(screen.getByRole("button", { name: "展开（后台任务）" }));
  expect(rows("后台任务")).toHaveLength(7);
  expect(rows("子代理")).toHaveLength(4);

  view.rerender(<AgentTaskProgress {...activity} projections={children(7)} />);
  expect(rows("后台任务")).toHaveLength(7);
  expect(rows("子代理")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "收起（后台任务）" }));
  expect(rows("后台任务")).toHaveLength(4);
  expect(rows("子代理")).toHaveLength(0);

  await user.click(screen.getByRole("button", { name: /^后台任务/ }));
  expect(
    screen.queryByRole("list", { name: "后台任务" }),
  ).not.toBeInTheDocument();
  expect(rows("子代理")).toHaveLength(7);
  expect(
    screen.queryByRole("button", { name: "展开（子代理）" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /^后台任务/ }));
  await user.click(screen.getByRole("button", { name: "展开（子代理）" }));
  expect(rows("子代理")).toHaveLength(7);
  expect(rows("后台任务")).toHaveLength(4);
  expect(agentApi.readSessionNative).not.toHaveBeenCalled();
  expect(agentApi.watchSessionNative).not.toHaveBeenCalled();
});

it("avoids single-row folds, then folds settled jobs first when live work finishes", async () => {
  const user = userEvent.setup();
  const statuses = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [`lc:worker-${i}`, "running"]),
  );
  const activity = { ...props, statuses, projections: children(6) };
  const events = jobs(5);
  const view = render(
    <AgentTaskProgress {...activity} events={events} backgroundJobs={5} />,
  );
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(rows("后台任务")).toHaveLength(5);
  expect(rows("子代理")).toHaveLength(4);
  const settled = events.map((_, i) => ({
    type: "job/settled",
    seq: 6 + i,
    time: 6 + i,
    data: {
      jobId: `job-${i}`,
      label: `root job ${i}`,
      owner: "root",
      status: "completed",
    },
  }));
  view.rerender(
    <AgentTaskProgress
      {...activity}
      events={[...events, ...settled]}
      backgroundJobs={0}
    />,
  );
  expect(rows("后台任务")).toHaveLength(0);
  expect(rows("子代理")).toHaveLength(6);
});

it("resets folds for a different root and prioritizes pending input over newer running children", async () => {
  const user = userEvent.setup();
  const activity = {
    ...props,
    events: jobs(7),
    backgroundJobs: 7,
    projections: children(7),
    statuses: { "lc:worker-2": "running", "lc:worker-0": "waiting_permission" },
  };
  const view = render(<AgentTaskProgress {...activity} />);
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(rows("子代理")).toHaveLength(2);
  expect(rows("子代理")[0]).toHaveTextContent("等待审批");
  expect(rows("子代理")[1]).toHaveTextContent("运行中");
  await user.click(screen.getByRole("button", { name: "展开（子代理）" }));
  expect(rows("子代理")).toHaveLength(7);
  view.rerender(
    <AgentTaskProgress
      {...activity}
      rootSessionId="lc:second"
      events={[...jobs(7), ...jobs(7, "second")]}
    />,
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(rows("子代理")).toHaveLength(2);
  expect(rows("后台任务")[0]).toHaveTextContent("second job 6");
  expect(screen.queryByText(/root job/)).not.toBeInTheDocument();
});

it("keeps ten activities visible, merges terminal events, ignores copied jobs and avoids stale running labels", async () => {
  const user = userEvent.setup();
  const events = jobs(3);
  const view = render(
    <AgentTaskProgress
      {...props}
      events={events}
      backgroundJobs={3}
      projections={children(7)}
    />,
  );
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(rows("子代理")).toHaveLength(7);
  expect(rows("后台任务")).toHaveLength(3);
  const settled: SessionWireEvent = {
    type: "job/settled",
    seq: 4,
    time: 4,
    data: {
      owner: "root",
      jobId: "job-2",
      label: "root job 2",
      status: "completed",
      finishedAt: 4,
    },
  };
  view.rerender(
    <AgentTaskProgress
      {...props}
      events={[...events, settled, ...jobs(1, "other")]}
      backgroundJobs={0}
      projections={emptyProjections}
    />,
  );
  expect(rows("后台任务")).toHaveLength(3);
  expect(rows("后台任务")[0]).toHaveTextContent("已完成");
  expect(screen.queryByText("运行中")).not.toBeInTheDocument();
  expect(screen.queryByText("other job 0")).not.toBeInTheDocument();
  view.rerender(
    <AgentTaskProgress
      {...props}
      events={[settled]}
      projections={emptyProjections}
    />,
  );
  expect(rows("后台任务")).toHaveLength(1);
  expect(rows("后台任务")[0]).toHaveTextContent("root job 2");
});

it("opens only a selected local child's read-only history and scopes the live watch to its root", async () => {
  const user = userEvent.setup();
  vi.mocked(agentApi.readSessionNative).mockResolvedValue(childRead);
  vi.mocked(agentApi.watchSessionNative).mockReturnValue(new Promise(() => {}));
  render(<AgentTaskProgress {...props} projections={catalog} />);
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  const dialog = screen.getByRole("dialog", { name: "子代理会话" });
  expect(
    within(dialog).getByRole("button", { name: "External worker" }),
  ).toBeDisabled();
  expect(agentApi.readSessionNative).not.toHaveBeenCalled();
  await user.click(
    within(dialog).getByRole("button", { name: "Inspect the candidate" }),
  );
  expect(
    await within(dialog).findByText("Child transcript marker"),
  ).toBeInTheDocument();
  expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
  expect(agentApi.readSessionNative).toHaveBeenCalledWith("lc:child", {
    rootSessionId: "lc:root",
    maxMessages: 12,
  });
  const [id, subscription, , options] = vi.mocked(agentApi.watchSessionNative)
    .mock.calls[0];
  expect([id, options]).toEqual([
    "lc:child",
    { maxMessages: 12, rootSessionId: "lc:root" },
  ]);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(agentApi.stopSessionNative).toHaveBeenCalledWith(subscription);
  expect(screen.getByRole("button", { name: "任务进度" })).toHaveFocus();
});

it("reloads the official catalog after a live catalog event and ignores a retired root's result", async () => {
  const user = userEvent.setup();
  let accept!: (read: AgentNativeSessionRead) => void;
  vi.mocked(agentApi.readSessionNative)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        accept = resolve;
      }),
    )
    .mockResolvedValueOnce({ ...childRead, projections: catalog });
  const view = render(
    <AgentTaskProgress
      {...props}
      projections={emptyProjections}
      catalogEventSeq={13}
    />,
  );
  expect(agentApi.readSessionNative).toHaveBeenCalledWith("lc:root", {
    maxMessages: 1,
  });
  view.rerender(
    <AgentTaskProgress
      {...props}
      rootSessionId="lc:second"
      projections={emptyProjections}
      catalogEventSeq={15}
    />,
  );
  expect(agentApi.readSessionNative).toHaveBeenLastCalledWith("lc:second", {
    maxMessages: 1,
  });
  await act(async () =>
    accept({
      ...childRead,
      projections: {
        ...catalog,
        values: {
          subagentCatalog: [
            { id: "old", label: "Retired child", mode: "one-shot" },
          ],
        },
      },
    }),
  );
  await user.click(screen.getByRole("button", { name: "任务进度" }));
  expect(
    screen.getByRole("button", { name: "Inspect the candidate" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Retired child" }),
  ).not.toBeInTheDocument();
});

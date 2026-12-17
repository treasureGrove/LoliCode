import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ViewActivityContext } from "@/components/ViewActivityContext";
import { latestNativeFailure } from "@/features/agent/agentRunFailure";
import { agentApi, type AgentNativeImagePreview } from "@/lib/api/agent";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  AgentNativeTranscript,
  hasNativeTranscriptContent,
} from "@/features/agent/AgentNativeTranscript";
import type {
  SessionAssistantStreamAttempt,
  SessionWireEvent,
} from "@/types/harness-session";

vi.mock("@/features/sessions/reader/SessionMarkdown", () => ({
  SessionMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const event = (
  seq: number,
  type: string,
  data: unknown,
  surfaceOp?: unknown,
): SessionWireEvent => ({
  seq,
  type,
  time: seq + 1,
  data: data as SessionWireEvent["data"],
  ...([
    "user/message",
    "assistant/message",
    "tool/result",
    "system/message",
  ].includes(type)
    ? { surfaceOp: (surfaceOp ?? "append") as SessionWireEvent["surfaceOp"] }
    : {}),
});
const user = (seq: number, content = `Question ${seq}`) =>
  event(seq, "user/message", {
    id: `user-${seq}`,
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text: content }],
  });
const assistant = (seq: number, turn: number, content: unknown[]) =>
  event(seq, "assistant/message", {
    turn,
    step: 1,
    message: { id: `assistant-${seq}`, role: "assistant", content },
    stream: [],
  });
const tool = (id = "same-call") => ({
  type: "tool-call",
  id,
  name: "write_file",
  arguments: '{"path":"result.txt"}',
});
const call = (seq: number, turn: number, name = "write_file") =>
  event(seq, "tool/call", {
    turn,
    step: 1,
    callId: "same-call",
    name,
    arguments: '{"path":"result.txt"}',
  });
const result = (seq: number, turn: number, output: string, failed = false) =>
  event(seq, "tool/result", {
    turn,
    step: 1,
    message: {
      id: `result-${seq}`,
      role: "tool",
      toolCallId: "same-call",
      isError: failed,
      content: [{ type: "text", text: output }],
    },
    ...(failed
      ? { error: { code: "FAILED", name: "Error", reason: output } }
      : {}),
  });
const attempt = (
  stream: SessionAssistantStreamAttempt["stream"],
): SessionAssistantStreamAttempt => ({
  attemptId: "fixture-attempt" as SessionAssistantStreamAttempt["attemptId"],
  turn: 1,
  step: 1,
  startedAfterSeq: 0 as SessionAssistantStreamAttempt["startedAfterSeq"],
  nextIndex: 1,
  stream,
});

describe("default native transcript", () => {
  it("pairs manual compaction receipts without leaking checkpoint or unrelated command content", () => {
    const start = event(1, "command/run", {
      commandId: "compact-1", name: "compact", source: { kind: "user" },
    });
    const receipt = "Compacted 4 history items (~3385 tokens).";
    const events = [
      start,
      event(2, "compaction/summary", { sourceCommandId: "compact-1", summary: "private summary" }),
      event(3, "user/message", {
        source: { kind: "compact-checkpoint", sourceCommandId: "compact-1" },
        content: [{ type: "text", text: "private replacement" }],
      }, { op: "replace", startSeq: 0, endSeq: 0 }),
      event(4, "command/done", { commandId: "other", kind: "success", text: "private output" }),
      event(5, "command/done", { commandId: "compact-1", kind: "success", text: receipt }),
    ];
    expect(hasNativeTranscriptContent([start])).toBe(false);
    expect(hasNativeTranscriptContent(events.slice(0, -1))).toBe(false);
    expect(hasNativeTranscriptContent(events.slice(1))).toBe(false);
    expect(hasNativeTranscriptContent(events)).toBe(true);
    const view = render(<AgentNativeTranscript projectPath="/project" events={events} />);
    expect(screen.getByText("/compact").closest("p")).toHaveTextContent(receipt);
    expect(screen.getByText("/compact").closest("p")).toHaveAttribute("data-native-event-seq", "5");
    expect(view.container.textContent).not.toContain("private");
  });

  it("labels each failed turn and hands only the matching failure to the retry footer", () => {
    const failed = (seq: number, turn: number, error: unknown) =>
      event(seq, "turn/end", { turn, reason: { kind: "error", error } });
    const events = [
      user(1),
      failed(2, 1, { code: "TIMEOUT", message: "private provider body" }),
      event(3, "turn/start", { turn: 2 }),
      user(4, "你好呀"),
      event(5, "user/message", { source: { kind: "skill-catalog" } }),
      failed(6, 2, {
        code: "PI_AI_ERROR",
        message: "Provider finish_reason: content_filter",
      }),
    ];
    const aliases = { "user-4": "sent-id" };
    const footer = latestNativeFailure(events, "sent-id", aliases);
    expect(footer?.seq).toBe(6);
    expect(footer?.message).toContain("内容过滤（content_filter）");
    expect(latestNativeFailure(events, "user-1", aliases)).toBeUndefined();
    expect(latestNativeFailure([...events, user(7)], "sent-id", aliases)).toBeUndefined();
    expect(latestNativeFailure([...events, event(7, "turn/start", { turn: 3 })], "sent-id", aliases)).toBeUndefined();
    const view = render(
      <AgentNativeTranscript projectPath="/project" events={events} footerFailureSeq={footer?.seq} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("超时（TIMEOUT）");
    expect(screen.queryByText(/内容过滤/)).toBeNull();
    view.rerender(<AgentNativeTranscript projectPath="/project" events={events} />);
    expect(screen.getByText(/内容过滤/)).toHaveAttribute("data-native-turn", "2");
    expect(view.container.textContent).not.toMatch(/private provider body|Provider finish_reason|PI_AI_ERROR/);
  });

  it.each([
    [{ code: "UNKNOWN", status: 429 }, "限流（HTTP_429）"],
    [{ code: "AUTH", message: "Provider finish_reason: content_filter" }, "认证失败（AUTH）"],
    [{ code: "PI_AI_ERROR", message: "Provider finish_reason: content_filter private" }, "PI_AI_ERROR"],
    [{ code: "NEW_CODE", message: "private" }, "本轮运行失败（NEW_CODE）"],
    [{ code: "private-key", message: "private" }, "本轮运行失败"],
  ])("uses safe error metadata for %o", (error, expected) => {
    render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[event(1, "turn/end", { turn: 1, reason: { kind: "error", error } })]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(expected);
    expect(status).not.toHaveTextContent(/private|content_filter/);
  });

  it("shows committed inter-agent messages with their own attribution", () => {
    const delegation = event(1, "user/message", {
      id: "agent-input",
      source: { kind: "agent-message", form: "relay", senderSessionId: "root-fixture" },
      content: [{ type: "text", text: "Check the generated page" }],
    });
    expect(hasNativeTranscriptContent([delegation])).toBe(true);
    render(<AgentNativeTranscript events={[delegation]} projectPath="/project" />);
    const message = screen.getByRole("article", { name: "智能体消息" });
    expect(within(message).getByText("Check the generated page")).toBeVisible();
    expect(screen.queryByRole("article", { name: "你的消息" })).toBeNull();
  });

  it("renders append-origin conversation, keeps step identity and hides model-only replacements and prompts", async () => {
    const raw = [
      event(0, "system/message", {
        turn: 1,
        step: 1,
        message: { content: [{ type: "text", text: "private system prompt" }] },
      }),
      user(1, "Visible question"),
      assistant(2, 1, [
        { type: "reasoning", text: "Native reasoning" },
        { type: "text", text: "Native answer" },
      ]),
      event(
        3,
        "user/message",
        {
          id: "compact",
          source: { kind: "compaction" },
          content: [{ type: "text", text: "model-only replacement" }],
        },
        { op: "replace", startSeq: 1, endSeq: 2 },
      ),
    ];
    const original = JSON.stringify(raw);
    const view = render(
      <AgentNativeTranscript
        events={raw}
        projectPath="/project"
        sessionId="lc:one"
      />,
    );
    expect(screen.getByText("Visible question")).toBeVisible();
    expect(screen.getByText("Native answer")).toBeVisible();
    expect(screen.queryByText("private system prompt")).toBeNull();
    expect(screen.queryByText("model-only replacement")).toBeNull();
    expect(
      view.container.querySelector('[data-native-event-seq="2"]'),
    ).toHaveAttribute("data-native-turn", "1");
    expect(
      view.container.querySelector('[data-native-event-seq="2"]'),
    ).toHaveAttribute("data-native-step", "1");
    expect(screen.queryByText("Native reasoning")).toBeNull();
    await userEvent.click(screen.getByText("思考过程"));
    expect(screen.getByText("Native reasoning")).toBeVisible();
    expect(JSON.stringify(raw)).toBe(original);
  });

  it("updates the declared tool in place and correlates reused call ids by turn and step", async () => {
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[
          assistant(0, 1, [tool()]),
          call(1, 1),
          result(2, 1, "first result"),
          assistant(3, 2, [tool()]),
          call(4, 2),
          result(5, 2, "second failure", true),
        ]}
      />,
    );
    const cards =
      view.container.querySelectorAll<HTMLDetailsElement>(".wb-tool");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-state", "completed");
    expect(cards[1]).toHaveAttribute("data-state", "error");
    await userEvent.click(cards[0].querySelector("summary")!);
    expect(within(cards[0]).getByText("first result")).toBeVisible();
    expect(within(cards[0]).queryByText("second failure")).toBeNull();
    await userEvent.click(cards[1].querySelector("summary")!);
    expect(within(cards[1]).getByRole("alert")).toHaveTextContent(
      "second failure",
    );
  });

  it("shows a paged-in tool result without fabricating an earlier assistant message", async () => {
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[result(10, 3, "result in this page")]}
      />,
    );
    expect(screen.getAllByRole("article")).toHaveLength(1);
    const card = view.container.querySelector<HTMLDetailsElement>(".wb-tool")!;
    expect(card).toHaveAttribute("data-state", "completed");
    await userEvent.click(card.querySelector("summary")!);
    expect(screen.getByText("result in this page")).toBeVisible();
  });

  it("assembles live compact chunks using the official block assembler and accepts its final block", () => {
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[user(0)]}
        activeAttempt={attempt([
          {
            type: "text-chunks",
            time0: 1,
            index: 0,
            dt: [1],
            texts: ["Raw ", "deltas"],
          },
          {
            type: "chunk",
            time: 3,
            chunk: {
              type: "block-end",
              index: 0,
              block: { type: "text", text: "Final official block" },
            },
          },
        ])}
      />,
    );
    expect(screen.getByText("Final official block")).toBeVisible();
    expect(screen.queryByText("Raw deltas")).toBeNull();
    view.rerender(
      <AgentNativeTranscript
        projectPath="/project"
        events={[
          user(0),
          assistant(1, 1, [{ type: "text", text: "Final official block" }]),
        ]}
      />,
    );
    expect(screen.getAllByText("Final official block")).toHaveLength(1);
    expect(
      screen.queryByRole("article", { name: "Agent 正在回复" }),
    ).toBeNull();
  });

  it("retains failed attempts and explicit termination reasons without dispatching an attempted tool", async () => {
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[
          event(0, "assistant/attempt", {
            turn: 1,
            step: 1,
            stream: [
              {
                type: "text-chunks",
                time0: 1,
                index: 0,
                dt: [],
                texts: ["Attempted output"],
              },
              {
                type: "chunk",
                time: 2,
                chunk: {
                  type: "block-end",
                  index: 1,
                  block: tool("not-dispatched"),
                },
              },
            ],
          }),
          assistant(1, 1, [{ type: "text", text: "Successful retry" }]),
          event(2, "turn/end", { turn: 1, reason: { kind: "max-tokens" } }),
        ]}
      />,
    );
    expect(screen.getByText("Successful retry")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "本轮达到模型输出上限",
    );
    expect(view.container.querySelectorAll(".wb-tool")).toHaveLength(0);
    await userEvent.click(screen.getByText("此模型尝试未形成回复"));
    expect(screen.getByText("Attempted output")).toBeVisible();
    expect(view.container.querySelectorAll(".wb-tool")).toHaveLength(0);
  });

  it("stops an undispatched tool when its own turn was cancelled, preserving later turns", () => {
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[
          assistant(0, 1, [tool()]),
          event(2, "turn/end", { turn: 1, reason: { kind: "aborted" } }),
          assistant(3, 2, [tool()]),
          call(4, 2),
        ]}
      />,
    );
    const cards = view.container.querySelectorAll(".wb-tool");
    expect(cards[0]).toHaveAttribute("data-state", "error");
    expect(cards[1]).toHaveAttribute("data-state", "running");
  });

  it("resolves upload images by explicit message aliases and keeps unresolved references visible", () => {
    const prompt = event(0, "user/message", {
      id: "official-message-id",
      role: "user",
      source: { kind: "user", rpcId: "request-id" },
      content: [
        {
          type: "image",
          attachment: { attachmentId: "opaque-image-id", name: "cached.png" },
        },
        {
          type: "image",
          attachment: {
            attachmentId: "another-image-id",
            name: "unresolved.png",
          },
        },
      ],
    });
    render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[prompt]}
        imageAttachmentsByMessage={{
          "ui-request-id": [
            {
              id: "image",
              fileName: "cached.png",
              dataUrl: "data:image/png;base64,AA==",
              mime: "image/png",
              bytes: 1,
            },
          ],
        }}
        messageAliases={{ "official-message-id": "ui-request-id" }}
      />,
    );
    expect(screen.getByRole("img", { name: "cached.png" })).toBeVisible();
    expect(screen.getByText("unresolved.png")).toBeVisible();
    expect(screen.queryByText("opaque-image-id")).toBeNull();
  });

  it("loads an uncached image near the viewport by its durable event and original block ordinal", async () => {
    const read = vi
      .spyOn(agentApi, "readSessionNativeImage")
      .mockResolvedValue({ mediaType: "image/png", data: "AA==" });
    let visibility: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          visibility = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const pictures = event(42, "user/message", {
      id: "with-history",
      source: { kind: "user" },
      content: [
        { type: "image", attachment: { name: "already-cached.png" } },
        { type: "text", text: "Image question" },
        {
          type: "image",
          attachment: { name: "historical.png", mediaType: "image/png" },
        },
        {
          type: "image",
          attachment: { name: "unsupported.svg", mediaType: "image/svg+xml" },
        },
      ],
    });
    try {
      render(
        <AgentNativeTranscript
          projectPath="/project"
          sessionId="lc:root"
          historyImageSessionId="lc:root"
          events={[pictures]}
          imageAttachmentsByMessage={{
            "with-history": [
              {
                id: "cached",
                fileName: "already-cached.png",
                dataUrl: "data:image/png;base64,AA==",
                mime: "image/png",
                bytes: 1,
              },
            ],
          }}
        />,
      );
      expect(
        screen.getByRole("img", { name: "already-cached.png" }),
      ).toBeVisible();
      expect(screen.getByText("unsupported.svg")).toBeVisible();
      expect(screen.getByText("historical.png")).toBeVisible();
      expect(read).not.toHaveBeenCalled();
      expect(visibility).toBeTypeOf("function");
      act(() =>
        visibility?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        ),
      );
      const preview = await screen.findByRole("img", {
        name: "historical.png",
      });
      expect(preview).toHaveAttribute("src", "data:image/png;base64,AA==");
      expect(read).toHaveBeenCalledWith("lc:root", "42", 2);
      fireEvent.error(preview);
      expect(screen.getByText("historical.png")).toBeVisible();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      read.mockRestore();
    }
  });

  it("bounds thumbnail reads and drops queued or late results for a hidden retained pane", async () => {
    const pending: ((image: AgentNativeImagePreview) => void)[] = [];
    const read = vi
      .spyOn(agentApi, "readSessionNativeImage")
      .mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );
    const pane = (active: boolean) => (
      <ViewActivityContext.Provider value={active}>
        <AgentNativeTranscript
          projectPath="/project"
          sessionId="lc:root"
          historyImageSessionId="lc:root"
          events={[
            event(3, "user/message", {
              id: "three-images",
              source: { kind: "user" },
              content: [0, 1, 2].map((i) => ({
                type: "image",
                attachment: {
                  name: "image-" + i + ".png",
                  mediaType: "image/png",
                },
              })),
            }),
          ]}
        />
      </ViewActivityContext.Provider>
    );
    try {
      const view = render(pane(true));
      expect(read).toHaveBeenCalledTimes(2);
      view.rerender(pane(false));
      await act(async () => {
        pending.forEach((resolve) =>
          resolve({ mediaType: "image/png", data: "AA==" }),
        );
      });
      expect(screen.queryByRole("img")).toBeNull();
      expect(screen.getByText("image-0.png")).toBeVisible();
      expect(screen.getByText("image-2.png")).toBeVisible();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  it("expands the local window before requesting older official history and retains mounted rows", () => {
    const scroll = vi.fn();
    const older = vi.fn();
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        sessionId="lc:first"
        events={Array.from({ length: 100 }, (_, index) => user(index))}
        hasMore
        onLoadEarlier={scroll}
        onLoadOlder={older}
      />,
    );
    expect(screen.getAllByRole("article")).toHaveLength(40);
    const last = screen.getByText("Question 99").closest("article");
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(screen.getAllByRole("article")).toHaveLength(80);
    expect(older).not.toHaveBeenCalled();
    expect(scroll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(screen.getAllByRole("article")).toHaveLength(100);
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(older).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Question 99").closest("article")).toBe(last);
    view.rerender(
      <AgentNativeTranscript
        projectPath="/project"
        sessionId="lc:second"
        events={[user(200)]}
      />,
    );
    expect(screen.queryByText("Question 99")).toBeNull();
    expect(screen.getByText("Question 200")).toBeVisible();
  });

  it("does not treat initialization or model context as a visible conversation", () => {
    expect(
      hasNativeTranscriptContent([
        event(0, "system/message", {
          message: { content: [{ type: "text", text: "system" }] },
        }),
      ]),
    ).toBe(false);
    expect(hasNativeTranscriptContent([user(1)])).toBe(true);
    expect(hasNativeTranscriptContent([], attempt([]))).toBe(true);
  });

  it("reveals newly fetched older records while preserving the existing row identities", () => {
    const loadOlder = vi.fn();
    const view = render(
      <AgentNativeTranscript
        projectPath="/project"
        events={[user(5), user(6)]}
        hasMore
        onLoadOlder={loadOlder}
      />,
    );
    const recent = screen.getByText("Question 6").closest("article");
    fireEvent.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(loadOlder).toHaveBeenCalledTimes(1);
    view.rerender(
      <AgentNativeTranscript
        projectPath="/project"
        events={[user(5), user(6)]}
        hasMore
        loadingEarlier
        onLoadOlder={loadOlder}
      />,
    );
    view.rerender(
      <AgentNativeTranscript
        projectPath="/project"
        events={[user(1), user(2), user(5), user(6)]}
        onLoadOlder={loadOlder}
      />,
    );
    expect(screen.getByText("Question 1")).toBeVisible();
    expect(screen.getByText("Question 6").closest("article")).toBe(recent);
  });
});

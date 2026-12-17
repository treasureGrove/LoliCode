import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { TavernPage } from "@/features/tavern/TavernPage";
import { TavernSidebar } from "@/features/tavern/TavernSidebar";
import {
  tavernSnapshotQuery,
  type TavernCharacter,
  type TavernSnapshot,
  type TavernStory,
} from "@/lib/api/tavern";
import zh from "@/i18n/locales/zh.json";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) => {
      let text = key
        .split(".")
        .reduce<unknown>(
          (data, part) => (data as Record<string, unknown>)?.[part],
          zh,
        );
      if (typeof text !== "string") return key;
      for (const [name, value] of Object.entries(values))
        text = (text as string).split(`{{${name}}}`).join(String(value));
      return text as string;
    },
    i18n: { language: "zh", resolvedLanguage: "zh" },
  }),
}));

const character: TavernCharacter = {
  id: "builtin:sillyloli",
  name: "sillyLoli",
  description: "原创犬娘",
  personality: "好奇",
  scenario: "工坊",
  firstMes: "你来啦！今天想做什么？",
  mesExample: "你好",
  systemPrompt: "扮演角色",
  postHistoryInstructions: "不要代替用户说话",
  alternateGreetings: [],
  tags: ["原创"],
  creator: "LoliCode",
  characterVersion: "1.0",
  sourceFormat: "builtin",
  hasAvatar: false,
  importedAt: 1,
};
const presets = [
  {
    id: "sillyloli",
    name: "sillyLoli",
    work: "LoliCode",
    tagline: "迷糊犬娘搭档",
    kind: "original",
    tags: ["犬娘", "创作"],
    firstMes: character.firstMes,
    added: false,
  },
  {
    id: "furina",
    name: "芙宁娜",
    work: "原神",
    tagline: "幕外生活",
    kind: "fan",
    tags: ["戏剧"],
    firstMes: "剧场见！",
    added: false,
  },
];
let stored: TavernSnapshot;
let failStory: boolean;
let failPresets: boolean;
let localEnabled: boolean;
let pauseAdd: (() => Promise<unknown>) | undefined;
let pauseSend: Promise<void> | undefined;
beforeEach(() => {
  stored = { characters: [], stories: [] };
  failStory = false;
  failPresets = false;
  localEnabled = false;
  pauseAdd = undefined;
  pauseSend = undefined;
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (command, args) => {
      if (command === "get_tavern_snapshot") return structuredClone(stored);
      if (command === "get_tavern_local_model")
        return {
          supported: true,
          installed: localEnabled,
          enabled: localEnabled,
          stage: localEnabled ? "running" : "notInstalled",
          downloadedBytes: 0,
          totalBytes: 6358750677,
          error: null,
          cpuFfnLayers: 0,
        };
      if (command === "get_tavern_catalog")
        return localEnabled
          ? {
              models: [
                {
                  id: "tavern-local:sbg-v2-9b-q4-16k",
                  name: "硅基女友 v2 9B · Q4_K_M · 16K",
                  channelName: "本机运行",
                },
              ],
              defaultModel: "tavern-local:sbg-v2-9b-q4-16k",
            }
          : { models: [], defaultModel: null };
      if (command === "install_tavern_local_model") {
        localEnabled = true;
        return;
      }
      if (command === "send_tavern_message") {
        if (pauseSend) await pauseSend;
        const { storyId, text, modelId } = args as {
          storyId: string;
          text: string;
          modelId: string;
        };
        expect(modelId).toBe("tavern-local:sbg-v2-9b-q4-16k");
        const story = stored.stories.find((item) => item.id === storyId)!;
        story.messages.push(
          { id: "user", role: "user", text, createdAt: 3, failed: false },
          {
            id: "reply",
            role: "assistant",
            text: "来啦，坐下来聊一会儿吧。",
            createdAt: 4,
            failed: false,
          },
        );
        return structuredClone(story);
      }
      if (command === "get_tavern_presets") {
        if (failPresets) throw new Error("目录读取失败");
        return presets.map((preset) => ({
          ...preset,
          added: stored.characters.some(
            (item) => item.id === `builtin:${preset.id}`,
          ),
        }));
      }
      if (command === "add_tavern_preset") {
        await pauseAdd?.();
        expect(args).toEqual({ presetId: "sillyloli" });
        const existing = stored.characters.find(
          (item) => item.id === character.id,
        );
        if (existing) return existing;
        stored.characters.push(character);
        return character;
      }
      if (command === "create_tavern_story") {
        if (failStory) throw new Error("本地保存失败");
        const selected = stored.characters.find(
          (item) => item.id === (args as { characterId: string }).characterId,
        )!;
        const story: TavernStory = {
          id: `story-${stored.stories.length}`,
          characterId: selected.id,
          title: `与${selected.name}的新故事`,
          createdAt: 2,
          updatedAt: 2,
          isGenerating: false,
          messages: [
            {
              id: "greeting",
              role: "assistant",
              text: selected.firstMes,
              createdAt: 2,
              failed: false,
            },
          ],
        };
        stored.stories.push(story);
        return story;
      }
      if (command === "delete_tavern_story") {
        const { storyId } = args as { storyId: string };
        stored.stories = stored.stories.filter((story) => story.id !== storyId);
        return;
      }
      if (command === "preview_tavern_context")
        return {
          preHistory: "",
          postHistory: "",
          includedEntries: [],
          excludedEntries: [],
          worldInfoChars: 0,
        };
      throw new Error(`Unexpected command: ${command}`);
    });
});
function mount(onOpenChannels = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TavernPage onOpenChannels={onOpenChannels} />
    </QueryClientProvider>,
  );
  return client;
}
async function showGallery(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByRole("button", {
    name: /^(从预设人物开始|添加)$/,
  });
  await user.click(trigger);
  if (trigger.getAttribute("aria-label") === "添加") {
    await user.click(await screen.findByRole("menuitem", { name: "预设人物" }));
  }
  return screen.findByRole("dialog");
}
async function openGallery(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await showGallery(user);
  await within(dialog).findByRole("button", { name: "与sillyLoli开始故事" });
  return dialog;
}
const calls = (command: string) =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === command);

describe("Tavern history rendering", () => {
  it("uses the bottom-flat composer without changing model selection or keyboard submission", async () => {
    const user = userEvent.setup();
    localEnabled = true;
    stored.characters = [character];
    stored.stories = [
      {
        id: "composer-story",
        characterId: character.id,
        title: "Composer test",
        createdAt: 1,
        updatedAt: 1,
        isGenerating: false,
        messages: [],
      },
    ];
    mount();
    const input = await screen.findByRole("textbox", {
      name: zh.tavern.messageInput,
    });
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveClass("tavern-composer-input");
    expect(input.parentElement).toHaveClass("tavern-composer");
    expect(input.parentElement?.parentElement).toHaveClass(
      "tavern-composer-area",
    );
    expect(input.parentElement).not.toHaveClass("rounded-xl", "shadow-sm");
    expect(screen.getByRole("combobox", { name: zh.tavern.model })).toHaveValue(
      "tavern-local:sbg-v2-9b-q4-16k",
    );
    await user.type(input, "hello");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(calls("send_tavern_message")).toHaveLength(0);
    let finishReply!: () => void;
    pauseSend = new Promise<void>((resolve) => {
      finishReply = resolve;
    });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("对方正在输入…")).toBeVisible();
    const main = screen.getByRole("main");
    expect(main.querySelectorAll(".tavern-typing-dots > span")).toHaveLength(3);
    expect(screen.getByRole("button", { name: zh.tavern.send })).toBeDisabled();
    expect(calls("send_tavern_message")).toHaveLength(1);
    expect(calls("send_tavern_message")[0][1]).toMatchObject({
      storyId: "composer-story",
      text: "hello",
      modelId: "tavern-local:sbg-v2-9b-q4-16k",
    });
    finishReply();
    expect(await screen.findByText("来啦，坐下来聊一会儿吧。")).toBeVisible();
    expect(screen.queryByText("对方正在输入…")).not.toBeInTheDocument();
    expect(main.querySelector(".tavern-typing-dots")).toBeNull();
    expect(input).toHaveValue("");
  });

  it("renders only the recent history at first and keeps the visible anchor when loading earlier messages", async () => {
    const user = userEvent.setup();
    stored.characters = [character];
    stored.stories = [
      {
        id: "long-story",
        characterId: character.id,
        title: "长对话",
        createdAt: 1,
        updatedAt: 1,
        isGenerating: false,
        messages: Array.from({ length: 150 }, (_, index) => ({
          id: `message-${index}`,
          role: "assistant",
          text: `历史消息 ${index}`,
          createdAt: index,
          failed: false,
        })),
      },
    ];
    mount();
    const latest = await screen.findByText("历史消息 149");
    const scroll = latest.closest("article")!.parentElement!.parentElement!;
    Object.defineProperty(scroll, "scrollHeight", {
      get: () => scroll.querySelectorAll("article").length * 100,
    });
    expect(screen.getAllByRole("article")).toHaveLength(64);
    expect(screen.queryByText("历史消息 0")).not.toBeInTheDocument();
    scroll.scrollTop = 17;

    await user.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(screen.getAllByRole("article")).toHaveLength(128);
    expect(screen.getByText("历史消息 149")).toBe(latest);
    expect(scroll.scrollTop).toBe(6417);
    await user.click(screen.getByRole("button", { name: "加载更早的消息" }));
    expect(screen.getByText("历史消息 0")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "加载更早的消息" }),
    ).not.toBeInTheDocument();
  });

  it("reuses cached characters when the sidebar mounts without reloading story history or bundled avatars", () => {
    const client = new QueryClient();
    client.setQueryData(
      tavernSnapshotQuery.queryKey,
      { characters: [{ ...character, hasAvatar: true }], stories: [] },
      { updatedAt: Date.now() - 60_000 },
    );
    render(
      <QueryClientProvider client={client}>
        <TavernSidebar
          compact={false}
          selectedId={null}
          onSelect={vi.fn()}
          onAdd={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: character.name })).toBeVisible();
    expect(calls("get_tavern_snapshot")).toHaveLength(0);
    expect(calls("get_tavern_avatar")).toHaveLength(0);
  });
});

describe("Tavern bundled character flow", () => {
  it("refreshes an empty model catalog after local setup and chats with the selected local model", async () => {
    const user = userEvent.setup();
    const openChannels = vi.fn();
    const client = mount(openChannels);
    const gallery = await openGallery(user);
    await user.click(
      within(gallery).getByRole("button", { name: "与sillyLoli开始故事" }),
    );
    const input = await screen.findByRole("textbox", { name: "故事消息" });
    expect(input).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "配置模型" }));
    expect(openChannels).toHaveBeenCalledOnce();
    localEnabled = true;
    await act(() =>
      client.invalidateQueries({ queryKey: ["tavern", "catalog"] }),
    );
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "陪我聊一会儿。");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("来啦，坐下来聊一会儿吧。")).toBeVisible();
    expect(stored.characters).toHaveLength(1);
    expect(stored.stories).toHaveLength(1);
    expect(calls("send_tavern_message")).toHaveLength(1);
    expect(
      vi
        .mocked(invoke)
        .mock.calls.every(([name]) => !name.includes("channel_center")),
    ).toBe(true);
  });
  it("starts from an empty library, searches and previews a card, then saves and opens its greeting without calling a model", async () => {
    const user = userEvent.setup();
    mount();
    await user.click(
      await screen.findByRole("button", { name: "从预设人物开始" }),
    );
    const dialog = await screen.findByRole("dialog");
    const search = within(dialog).getByRole("textbox", {
      name: "搜索人物、作品或标签",
    });
    await within(dialog).findByRole("heading", { name: "芙宁娜" });
    await user.type(search, "原神");
    expect(
      within(dialog).queryByRole("heading", { name: "sillyLoli" }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole("heading", { name: "芙宁娜" }),
    ).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, "不存在的人物");
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "没有找到匹配的人物",
    );
    await user.clear(search);
    await user.type(search, "犬娘");
    const card = within(dialog).getByRole("article", { name: "sillyLoli" });
    await user.click(within(card).getByText("看看开场"));
    expect(within(card).getByText(character.firstMes)).toBeVisible();
    await user.click(
      within(card).getByRole("button", { name: "与sillyLoli开始故事" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(await screen.findByText("与sillyLoli的新故事")).toBeInTheDocument();
    expect(screen.getByText(character.firstMes)).toBeVisible();
    expect(stored.characters).toHaveLength(1);
    expect(stored.stories).toHaveLength(1);
    expect(calls("send_tavern_message")).toHaveLength(0);
    expect(calls("get_tavern_avatar")).toHaveLength(0);
  });

  it("keeps existing imported cards, edited presets and stories when starting an already added character", async () => {
    const user = userEvent.setup();
    const edited = { ...character, firstMes: "用户修改的开场白" };
    stored.characters = [
      {
        ...character,
        id: "imported-card",
        name: "我的角色",
        sourceFormat: "V2",
      },
      edited,
    ];
    stored.stories = [
      {
        id: "old-story",
        characterId: "imported-card",
        title: "已有故事",
        createdAt: 1,
        updatedAt: 1,
        isGenerating: false,
        messages: [],
      },
    ];
    const client = mount();
    const dialog = await openGallery(user);
    expect(
      within(
        within(dialog).getByRole("article", { name: "sillyLoli" }),
      ).getByText("已在角色库"),
    ).toBeVisible();
    await user.click(
      within(dialog).getByRole("button", { name: "与sillyLoli开始故事" }),
    );
    await screen.findByText("与sillyLoli的新故事");
    expect(screen.getByText(edited.firstMes)).toBeVisible();
    expect(stored.characters).toHaveLength(2);
    expect(
      client
        .getQueryData<TavernSnapshot>(["tavern", "snapshot"])
        ?.stories.some((story) => story.id === "old-story"),
    ).toBe(true);
  });

  it("retains a successfully added card if story saving fails and retries without duplicating the character", async () => {
    const user = userEvent.setup();
    failStory = true;
    mount();
    const dialog = await openGallery(user);
    await user.click(
      within(dialog).getByRole("button", { name: "与sillyLoli开始故事" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "本地保存失败",
    );
    expect(stored.characters).toHaveLength(1);
    expect(stored.stories).toHaveLength(0);
    failStory = false;
    await user.click(
      within(dialog).getByRole("button", { name: "与sillyLoli开始故事" }),
    );
    await screen.findByText("与sillyLoli的新故事");
    expect(stored.characters).toHaveLength(1);
    expect(stored.stories).toHaveLength(1);
  });

  it("prevents duplicate starts while adding and recovers a failed catalog load", async () => {
    const user = userEvent.setup();
    failPresets = true;
    mount();
    const dialog = await showGallery(user);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "预设人物暂时无法读取",
    );
    failPresets = false;
    await user.click(within(dialog).getByRole("button", { name: "重试" }));
    let release!: () => void;
    pauseAdd = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const start = await within(dialog).findByRole("button", {
      name: "与sillyLoli开始故事",
    });
    await user.dblClick(start);
    await waitFor(() => expect(start).toBeDisabled());
    expect(calls("add_tavern_preset")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
    release();
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(stored.stories).toHaveLength(1);
  });

  it("allows browsing but blocks starting another story during generation", async () => {
    const user = userEvent.setup();
    stored.characters = [character];
    stored.stories = [
      {
        id: "active",
        characterId: character.id,
        title: "生成中的故事",
        createdAt: 1,
        updatedAt: 1,
        isGenerating: true,
        messages: [],
      },
    ];
    mount();
    await screen.findByText("对方正在输入…");
    const dialog = await openGallery(user);
    expect(
      within(dialog).getByRole("button", { name: "与sillyLoli开始故事" }),
    ).toBeDisabled();
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "当前故事正在生成",
    );
    expect(calls("add_tavern_preset")).toHaveLength(0);
  });

  it("opens the latest story and keeps older stories selectable and deletable", async () => {
    const user = userEvent.setup();
    stored.characters = [character];
    stored.stories = [
      { id: "old", title: "早期故事", updatedAt: 1 },
      { id: "latest", title: "最近故事", updatedAt: 2 },
    ].map((story) => ({
      ...story,
      characterId: character.id,
      createdAt: 1,
      isGenerating: false,
      messages: [],
    }));
    mount();
    expect(await screen.findByText("最近故事")).toBeVisible();
    expect(calls("create_tavern_story")).toHaveLength(0);

    const showStories = async () => {
      await user.click(screen.getByRole("button", { name: "打开对话菜单" }));
      return screen.findByRole("dialog");
    };
    const history = await showStories();
    await user.click(within(history).getByRole("button", { name: "早期故事" }));
    expect(await screen.findByText("早期故事")).toBeVisible();
    const oldStory = await showStories();
    await user.click(
      within(oldStory).getByRole("button", { name: "删除这个故事" }),
    );
    await waitFor(() =>
      expect(stored.stories.map(({ id }) => id)).toEqual(["latest"]),
    );
    await user.click(
      within(oldStory).getByRole("button", { name: "开始新故事" }),
    );
    expect(await screen.findByText("与sillyLoli的新故事")).toBeVisible();
    expect(stored.stories.map(({ id }) => id)).toContain("latest");
    expect(calls("create_tavern_story")).toHaveLength(1);
  });

  it("formats standalone assistant actions without rewriting the transcript or other Markdown", async () => {
    const user = userEvent.setup();
    const firstReply =
      "*我停下，指尖还悬在键上。 *\n\n你也能听见吗？\n\n*我抬起头。*";
    const messages = [
      { role: "assistant", text: firstReply },
      { role: "user", text: "*这是我自己输入的星号。 *" },
      {
        role: "assistant",
        text: "*我翻开笔记。 *\n\n```text\n*保留代码中的星号。 *\n```\n\n- 保留列表格式\n\n公式 $a*b$",
      },
    ] as const;
    stored.characters = [character];
    stored.stories = [
      {
        id: "action-markers",
        characterId: character.id,
        title: "动作格式",
        createdAt: 1,
        updatedAt: 4,
        isGenerating: false,
        messages: messages.map((message, index) => ({
          ...message,
          id: `action-${index}`,
          createdAt: index + 1,
          failed: false,
        })),
      },
    ];
    mount();

    const action = await screen.findByText("我停下，指尖还悬在键上。");
    expect(action.closest("em")).toBeVisible();
    expect(screen.getByText("我抬起头。").closest("em")).toBeVisible();
    expect(screen.getByText("你也能听见吗？")).toBeVisible();
    expect(screen.getByText("*这是我自己输入的星号。 *")).toBeVisible();
    expect(screen.getByText("我翻开笔记。").closest("em")).toBeVisible();
    expect(
      screen.getByText("*保留代码中的星号。 *").closest("pre"),
    ).toBeVisible();
    expect(screen.getByText("保留列表格式").closest("li")).toBeInTheDocument();
    expect(screen.getByText("公式").closest("p")).toHaveTextContent("a*b");

    const reply = action.closest<HTMLElement>(".wb-chat-bubble")!;
    await user.click(within(reply).getByRole("button", { name: "复制消息" }));
    expect(await navigator.clipboard.readText()).toBe(firstReply);
    expect(stored.stories[0].messages[0].text).toBe(firstReply);
  });

  it("couples deep-thinking bubbles, alternate greeting branches, regeneration, and zero-quota indicators into the character chat UI", async () => {
    const user = userEvent.setup();
    localEnabled = true;
    stored.characters = [
      {
        ...character,
        alternateGreetings: ["第二段开场白：欢迎回到工坊！"],
      },
    ];
    stored.stories = [
      {
        id: "coupled-story",
        characterId: character.id,
        title: "深度耦合对话",
        createdAt: 1,
        updatedAt: 2,
        isGenerating: false,
        messages: [
          {
            id: "greeting-1",
            role: "assistant",
            text: character.firstMes,
            createdAt: 1,
            failed: false,
          },
          {
            id: "user-1",
            role: "user",
            text: "今天工坊有什么新发明？",
            createdAt: 2,
            failed: false,
          },
          {
            id: "assistant-1",
            role: "assistant",
            text: "<think>\n先想想桌上的齿轮机关\n</think>\n\n我刚刚拼好了一台发条八音盒！",
            createdAt: 3,
            failed: false,
          },
        ],
      },
    ];
    mount();
    expect(await screen.findByText("本机离线 · 0 额度")).toBeVisible();
    expect(screen.getByText("深度思考 · 角色内心推演")).toBeInTheDocument();
    expect(screen.getByText("先想想桌上的齿轮机关")).toBeInTheDocument();
    expect(screen.getByText("我刚刚拼好了一台发条八音盒！")).toBeVisible();

    // Alternate greeting branch switching on the opening message
    expect(screen.getByText("1/2")).toBeVisible();
    expect(screen.getByText(character.firstMes)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "下一版本" }));
    expect(screen.getByText("第二段开场白：欢迎回到工坊！")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "上一版本" }));
    expect(screen.getByText(character.firstMes)).toBeVisible();

    // Regenerate the assistant reply and switch between versions
    await user.click(screen.getByRole("button", { name: "重新生成回复" }));
    expect(await screen.findByText("来啦，坐下来聊一会儿吧。")).toBeVisible();
  });
});

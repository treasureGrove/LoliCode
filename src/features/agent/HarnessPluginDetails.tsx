import { useState } from "react";
import { copyText } from "@/lib/clipboard";
import type { AgentHarnessPluginCatalog } from "@/types/agent";

export const HARNESS_PLUGIN_LABELS: Record<
  string,
  { name: string; description: string }
> = {
  cua: {
    name: "电脑操作",
    description:
      "允许本地 Agent 查看和操作已授权的应用。仅在完整权限或逐次确认下生效，首次访问应用时会请求授权。",
  },
  terminal: {
    name: "持久终端",
    description: "在任务执行期间复用终端进程和命令状态。",
  },
  ralph: {
    name: "Ralph",
    description: "用会话目标持续跟进任务，直到满足完成条件。",
  },
  "session-search": {
    name: "历史会话检索",
    description:
      "允许 Agent 使用 SQLite 全文索引检索与阅读当前工作区的历史会话。",
  },
  "session-titles": {
    name: "动态会话标题",
    description: "随着用户多轮提问推进，自动刷新与概括当前会话标题。",
  },
  "badge-skill": {
    name: "徽章标记技能",
    description: "为生成的文档、PR 与交付物添加 Powered by DSH 徽章。",
  },
  worktree: {
    name: "Git 工作树工具",
    description: "允许模型创建并切换独立的 Git Worktree 隔离开发分支。",
  },
  "auto-review": {
    name: "工具自动安全审查",
    description: "在自动权限预设下对每次工具调用执行 LLM 逐项安全授权审查。",
  },
};

export function HarnessMcpConfig({
  bundle,
}: {
  bundle: AgentHarnessPluginCatalog["bundles"][number];
}) {
  const [result, setResult] = useState<"copied" | "error" | null>(null);
  if (bundle.id !== "cua" || !bundle.mcpConfig) return null;
  const config = bundle.mcpConfig;
  return (
    <div className="wb-extension-meta">
      <button
        type="button"
        className="underline underline-offset-2"
        title="供其他 MCP 客户端使用，独立于本地插件开关，连接后需单独授权"
        onClick={async () => {
          try {
            await copyText(JSON.stringify(config, null, 2));
            setResult("copied");
          } catch {
            setResult("error");
          }
        }}
      >
        复制 MCP 配置
      </button>
      {result === "copied" && <span role="status">已复制</span>}
      {result === "error" && <span role="alert">复制失败，请重试</span>}
    </div>
  );
}

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AgentProjectMenu } from "@/features/agent/AgentProjectMenu";
import { AgentSessionMenu } from "@/features/agent/AgentSessionMenu";

function renderMenus() {
  const outside = vi.fn();
  render(
    <>
      <AgentProjectMenu
        name="工坊"
        pinned={false}
        disabled={false}
        onRename={vi.fn()}
        onTogglePin={vi.fn()}
        onRemove={vi.fn()}
      />
      <AgentSessionMenu
        session={{
          id: "session",
          title: "草稿",
          projectPath: "D:/fixture",
          createdAt: 1,
          updatedAt: 2,
        }}
        disabled={false}
        active={false}
        onRename={vi.fn()}
        onPin={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
      />
      <button onClick={outside}>新任务</button>
    </>,
  );
  return outside;
}

describe("agent sidebar menu to dialog focus", () => {
  it.each([
    ["管理项目：工坊", "重命名项目", "重命名项目"],
    ["管理会话：草稿", "重命名", "重命名会话"],
    ["管理会话：草稿", "删除会话", "删除会话"],
  ])(
    "only locks the page for the %s → %s dialog",
    async (name, item, title) => {
      const user = userEvent.setup();
      const outside = renderMenus();
      const trigger = screen.getByRole("button", { name });
      const original = document.body.style.pointerEvents;
      await user.click(trigger);
      expect(document.body.style.pointerEvents).toBe(original);
      await user.click(screen.getByRole("menuitem", { name: item }));
      const dialog = screen.getByRole("dialog", { name: title });
      expect(document.body.style.pointerEvents).toBe("none");
      const first =
        within(dialog).queryByRole("textbox") ??
        within(dialog).getByRole("button", { name: "取消" });
      await waitFor(() => expect(first).toHaveFocus());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(document.body.style.pointerEvents).toBe(original);
      await user.click(screen.getByRole("button", { name: "新任务" }));
      expect(outside).toHaveBeenCalledOnce();
    },
  );
});

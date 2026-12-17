import { render, screen, fireEvent } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AgentWorkspaceNotice } from "@/features/agent/AgentWorkspaceNotice";
import type { SessionWireEvent } from "@/types/harness-session";

const props = {
  disabled: false,
  events: [],
  projections: {
    kind: "sequenced" as const,
    asOfSeq: 8,
    values: { workingDirectory: "/project", lolicodeLegacyDirectory: "/other" },
  },
  onChoose: vi.fn(),
};

it("shows the prior path as text and only opens a picker on demand", () => {
  const { rerender } = render(<AgentWorkspaceNotice {...props} disabled />);
  expect(screen.getByText("/other")).toBeVisible();
  const button = screen.getByRole("button", { name: "打开其他工作区" });
  expect(button).toBeDisabled();
  expect(props.onChoose).not.toHaveBeenCalled();
  rerender(<AgentWorkspaceNotice {...props} />);
  fireEvent.click(button);
  expect(props.onChoose).toHaveBeenCalledTimes(1);
});

it("hides stale hints on live root changes, restoration or session switches", () => {
  const { rerender } = render(<AgentWorkspaceNotice {...props} />);
  rerender(
    <AgentWorkspaceNotice
      {...props}
      events={[{ type: "workspace-root/change", seq: 9 } as SessionWireEvent]}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  rerender(
    <AgentWorkspaceNotice
      {...props}
      projections={{
        ...props.projections,
        values: { ...props.projections.values, workingDirectory: "/other" },
      }}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  rerender(<AgentWorkspaceNotice {...props} projections={undefined} />);
  expect(screen.queryByRole("status")).toBeNull();
});

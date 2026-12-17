import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import type {
  AgentNativeSessionRead,
  SessionWireEvent,
} from "@/types/harness-session";

interface Props {
  projections?: AgentNativeSessionRead["projections"];
  events: readonly SessionWireEvent[];
  disabled: boolean;
  onChoose: () => void;
}

// Older journals contain model-selected paths. Only a directory chosen in
// the desktop picker may open another project. Never pass this hint to it.
export function AgentWorkspaceNotice({
  projections,
  events,
  disabled,
  onChoose,
}: Props) {
  if (projections?.kind !== "sequenced") return null;
  const { lolicodeLegacyDirectory: hint, workingDirectory } =
    projections.values;
  if (
    typeof hint !== "string" ||
    !hint ||
    hint === workingDirectory ||
    events.some((event) => event.type === "workspace-root/change")
  )
    return null;
  return (
    <div role="status" className="wb-notice">
      <Notice
        title="此会话曾切换过工作目录"
        tone="neutral"
        actions={
          <Button
            variant="quiet"
            size="compact"
            disabled={disabled}
            onClick={onChoose}
          >
            打开其他工作区
          </Button>
        }
      >
        <bdi className="break-all">{hint}</bdi>
        <div>
          继续时会尝试恢复当前项目内可访问的子目录。其他目录需要另行打开，原会话会保留。
        </div>
      </Notice>
    </div>
  );
}

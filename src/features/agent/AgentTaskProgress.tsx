import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useAgentNativeSession } from "@/hooks/useAgentNativeSession";
import { agentApi } from "@/lib/api/agent";
import type {
  AgentNativeSessionRead,
  SessionWireEvent,
} from "@/types/harness-session";
import {
  AgentTaskActivities,
  canOpen,
  hasJobActivity,
  type Child,
} from "./AgentTaskActivities";
import {
  AgentNativeTranscript,
  hasNativeTranscriptContent,
} from "./AgentNativeTranscript";

type Projections = Extract<
  AgentNativeSessionRead["projections"],
  { kind: "sequenced" }
>;
const appRegion = { WebkitAppRegion: "no-drag" } as CSSProperties;
const noEvents: readonly SessionWireEvent[] = [];

function childrenFromCatalog(projections?: Projections): Child[] {
  const catalog = projections?.values.subagentCatalog;
  if (!Array.isArray(catalog)) return [];
  const children = new Map<string, Child>();
  for (const entry of catalog) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { id, label, name, mode } = entry;
    if (
      typeof id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
      (mode !== "one-shot" &&
        mode !== "continuable" &&
        mode !== "external" &&
        mode !== "unknown")
    )
      continue;
    children.set(id, {
      id: `lc:${id}`,
      label:
        (typeof label === "string" && label.trim()) ||
        (typeof name === "string" && name.trim()) ||
        `子代理 ${id.slice(0, 8)}`,
      mode,
      time: typeof entry.createdAt === "number" ? entry.createdAt : 0,
    });
  }
  return [...children.values()];
}

function ChildTranscript({
  rootSessionId,
  childId,
  projectPath,
}: {
  rootSessionId: string;
  childId: string;
  projectPath: string;
}) {
  const native = useAgentNativeSession(childId, { rootSessionId });
  const display = hasNativeTranscriptContent(
    native.events,
    native.activeAttempt,
  );
  return (
    <div className="wb-chat min-h-0">
      <div className="wb-chat-content">
        {native.error && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <span>{native.error}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void native.refresh()}
            >
              重新读取
            </Button>
          </div>
        )}
        {!display && !native.error && (
          <p role="status" className="text-sm text-fg-3">
            {native.ready
              ? "暂时没有可显示的会话消息。"
              : "正在读取子代理会话…"}
          </p>
        )}
        {display && (
          <AgentNativeTranscript
            projectPath={projectPath}
            events={native.events}
            activeAttempt={native.activeAttempt}
            hasMore={native.hasMore}
            loadingEarlier={native.loading}
            onLoadOlder={native.loadOlder}
          />
        )}
      </div>
    </div>
  );
}

export function AgentTaskProgress({
  active,
  rootSessionId,
  projectPath,
  projections,
  catalogEventSeq,
  events = noEvents,
  statuses,
  backgroundJobs,
  showProgress,
  progressId,
  onJumpToProgress,
}: {
  active: boolean;
  rootSessionId?: string;
  projectPath: string;
  projections: AgentNativeSessionRead["projections"] | undefined;
  catalogEventSeq?: number;
  events?: readonly SessionWireEvent[];
  statuses?: Record<string, string>;
  backgroundJobs?: number;
  showProgress: boolean;
  progressId: string;
  onJumpToProgress: () => void;
}) {
  const baseline = projections?.kind === "sequenced" ? projections : undefined;
  const baselineSeq = baseline?.asOfSeq ?? -1;
  const [loaded, setLoaded] = useState<{ root: string; value: Projections }>();
  const [openRoot, setOpenRoot] = useState<string>();
  const [childId, setChildId] = useState<string>();
  const jumpOnClose = useRef(false);
  useEffect(() => {
    if (active && openRoot === rootSessionId) return;
    setOpenRoot(undefined);
    setChildId(undefined);
  }, [active, openRoot, rootSessionId]);
  useEffect(() => {
    if (
      !active ||
      !rootSessionId ||
      catalogEventSeq === undefined ||
      catalogEventSeq <= baselineSeq
    )
      return;
    // Follow only sends projection values in its opening snapshot. A new catalog
    // event asks for the upstream projection without restarting the root observer.
    let obsolete = false;
    void agentApi
      .readSessionNative(rootSessionId, { maxMessages: 1 })
      .then(({ projections }) => {
        if (
          !obsolete &&
          projections?.kind === "sequenced" &&
          projections.asOfSeq >= catalogEventSeq
        )
          setLoaded({ root: rootSessionId, value: projections });
      })
      .catch(() => {
        // The original root history and jump target remain usable during a rollover.
      });
    return () => {
      obsolete = true;
    };
  }, [active, rootSessionId, catalogEventSeq, baselineSeq]);
  const catalog =
    rootSessionId &&
    loaded?.root === rootSessionId &&
    loaded.value.asOfSeq > baselineSeq
      ? loaded.value
      : baseline;
  const children = useMemo(
    () => (rootSessionId ? childrenFromCatalog(catalog) : []),
    [rootSessionId, catalog],
  );
  const hasJobs = useMemo(
    () => rootSessionId && hasJobActivity(events, rootSessionId),
    [events, rootSessionId],
  );
  if (!rootSessionId || (!children.length && !hasJobs)) {
    return showProgress ? (
      <button
        type="button"
        className="wb-task-progress"
        aria-controls={progressId}
        title="查看当前任务进度"
        onClick={onJumpToProgress}
        style={appRegion}
      >
        <ListChecks aria-hidden="true" />
        任务进度
      </button>
    ) : null;
  }
  const open = active && rootSessionId === openRoot;
  const child = open
    ? children.find((entry) => entry.id === childId && canOpen(entry))
    : undefined;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpenRoot(next ? rootSessionId : undefined);
        if (!next) setChildId(undefined);
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className="wb-task-progress"
          title={hasJobs ? "查看会话活动" : "查看子代理会话"}
          style={appRegion}
        >
          <ListChecks aria-hidden="true" />
          任务进度
        </button>
      </DialogTrigger>
      <DialogContent
        className="max-w-3xl"
        onCloseAutoFocus={(event) => {
          if (!jumpOnClose.current) return;
          jumpOnClose.current = false;
          event.preventDefault();
          onJumpToProgress();
        }}
      >
        <DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>
              {child || !hasJobs ? "子代理会话" : "会话活动"}
            </DialogTitle>
            <DialogClose asChild>
              <Button type="button" size="sm" variant="quiet">
                关闭
              </Button>
            </DialogClose>
          </div>
          <DialogDescription>
            {child
              ? `正在查看 ${child.label} 的会话记录`
              : hasJobs
                ? "后台任务仅显示已加载的会话记录。"
                : "选择子代理查看会话记录。"}
          </DialogDescription>
          {child && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              onClick={() => setChildId(undefined)}
            >
              返回子代理列表
            </Button>
          )}
        </DialogHeader>
        {child && (
          <div className="lolicode-workbench wb-unified flex min-h-0 flex-col border-t border-border">
            <ChildTranscript
              key={child.id}
              rootSessionId={rootSessionId}
              childId={child.id}
              projectPath={projectPath}
            />
          </div>
        )}
        <div hidden={!!child} className="min-h-0 overflow-y-auto px-6 pb-6">
          <AgentTaskActivities
            key={rootSessionId}
            root={rootSessionId}
            sessions={children}
            statuses={statuses}
            events={events}
            backgroundJobs={backgroundJobs}
            onSelect={setChildId}
            hidden={!!child}
          />
          {showProgress && (
            <DialogClose asChild>
              <Button
                type="button"
                variant="quiet"
                size="sm"
                className="mt-3"
                onClick={() => {
                  jumpOnClose.current = true;
                }}
              >
                定位到当前进度
              </Button>
            </DialogClose>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

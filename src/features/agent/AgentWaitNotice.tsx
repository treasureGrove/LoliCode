import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";

// Brief IPCs should not shift the composer. Only this small status rerenders
// on each tick, and screen readers announce the action once, not every second.
export function AgentWaitNotice({
  label,
  onRefresh,
}: {
  label: string;
  onRefresh?: () => void;
}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);
  if (elapsed < 2) return null;
  return (
    <div className="wb-queue-recovery wb-wait-notice">
      <LoaderCircle aria-hidden="true" size={14} className="motion-safe:animate-spin shrink-0" />
      <span role="status">{label}</span>
      <time className="shrink-0 tabular-nums" dateTime={`PT${elapsed}S`}>{elapsed} 秒</time>
      {onRefresh && elapsed >= 5 && (
        <button type="button" onClick={onRefresh} title="只读取会话状态，不会重新发送消息">
          刷新状态
        </button>
      )}
    </div>
  );
}

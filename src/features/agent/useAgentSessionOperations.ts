import { useRef, useState } from "react";

type SessionOperation =
  | { kind: "send" | "retry" | "config" | "enqueue" | "steer" | "metadata" }
  | { kind: "queue-now" | "queue-recall" | "queue-remove"; requestId: string };

// Only serialize conflicting writes to the same session. The ref closes the
// double-click window before React commits. Stop has its own request ledger.
export function useAgentSessionOperations() {
  const current = useRef(new Map<string, SessionOperation>());
  const [operations, setOperations] = useState(current.current);
  function begin(id: string, operation: SessionOperation) {
    if (current.current.has(id)) return;
    current.current = new Map(current.current).set(id, operation);
    setOperations(current.current);
    return () => {
      if (current.current.get(id) !== operation) return;
      current.current = new Map(current.current);
      current.current.delete(id);
      setOperations(current.current);
    };
  }
  return { operations, begin, has: (id: string) => current.current.has(id) };
}

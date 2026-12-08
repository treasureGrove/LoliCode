import "./index.css";
import "./styles/lolicode.css";
import "./styles/workspace-refresh.css";

if (
  new URLSearchParams(window.location.search).get("remoteAssistanceHost") ===
  "1"
) {
  void import("@/features/remote-assistance/hostWorker").then(
    ({ startAssistanceHost }) => startAssistanceHost(),
  );
} else {
  void import("@/app/bootstrap").then(({ bootstrap }) => bootstrap());
}

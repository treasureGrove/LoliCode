import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { agentFilesApi, type AgentFilePreview } from "@/lib/api/agent-files";

const MAX_ASSETS = 64;
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;

type HtmlAsset = {
  kind: "script" | "stylesheet";
  reference: string;
  text: string;
};

type PreparedHtml = { preview: AgentFilePreview; sessionId: string } & (
  | { assets: HtmlAsset[] }
  | { error: string }
);

// Adapted from DeepSeek Harness's HTML preview packer (MIT). Only direct
// classic .js scripts and .css stylesheets are fetched through file IPC.
async function readAssets(
  sessionId: string,
  preview: AgentFilePreview,
  signal: AbortSignal,
): Promise<HtmlAsset[]> {
  const template = document.createElement("template");
  template.innerHTML = preview.content ?? "";
  if (template.content.querySelector("base[href]")) return [];

  const encoder = new TextEncoder();
  let totalBytes = preview.sizeBytes;
  const assets: HtmlAsset[] = [];
  const seen = new Set<string>();
  for (const element of template.content.querySelectorAll(
    "script[src], link[href]",
  )) {
    const isScript = element.localName === "script";
    const type = element.getAttribute("type")?.trim().toLowerCase() ?? "";
    if (
      isScript &&
      !["", "text/javascript", "application/javascript"].includes(type)
    )
      continue;
    if (!isScript && !element.matches('link[rel~="stylesheet" i]')) continue;

    const reference = element.getAttribute(isScript ? "src" : "href")!;
    if (!reference || /^(?:[a-z][a-z\d+.-]*:|[/\\#?])/i.test(reference))
      continue;
    const path = reference.split(/[?#]/, 1)[0];
    if (!(isScript ? /\.js$/i : /\.css$/i).test(path)) continue;
    const kind = isScript ? "script" : "stylesheet";
    const key = `${kind}:${reference}`;
    if (seen.has(key)) continue;
    if (assets.length >= MAX_ASSETS)
      throw new Error("HTML 预览最多支持 64 个本地依赖");

    signal.throwIfAborted();
    const text = await agentFilesApi.readHtmlDependency(
      sessionId,
      preview.path,
      decodeURIComponent(path),
    );
    signal.throwIfAborted();
    totalBytes += encoder.encode(text).byteLength;
    if (totalBytes > MAX_BUNDLE_BYTES)
      throw new Error("HTML 和本地依赖合计超过 32 MB");
    assets.push({ kind, reference, text });
    seen.add(key);
  }
  return assets;
}

function HtmlFrame({
  preview,
  assets,
}: {
  preview: AgentFilePreview;
  assets: HtmlAsset[];
}) {
  const sent = useRef(false);
  return (
    <iframe
      title={`HTML 交互预览：${preview.name}`}
      src={convertFileSrc("document", "lolicode-html")}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      onLoad={(event) => {
        if (sent.current) return;
        sent.current = true;
        // The frame has an opaque origin. Send the prepared bundle once to
        // this window proxy. It has no callback for requesting local files.
        event.currentTarget.contentWindow?.postMessage(
          {
            type: "lolicode:html-preview",
            html: preview.content ?? "",
            assets,
          },
          "*",
        );
      }}
    />
  );
}

export function AgentInteractiveHtmlPreview({
  sessionId,
  preview,
}: {
  sessionId: string;
  preview: AgentFilePreview;
}) {
  const [result, setResult] = useState<PreparedHtml>();
  useEffect(() => {
    const controller = new AbortController();
    void readAssets(sessionId, preview, controller.signal).then(
      (assets) => {
        if (!controller.signal.aborted)
          setResult({ preview, sessionId, assets });
      },
      (error) => {
        if (!controller.signal.aborted)
          setResult({
            preview,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
      },
    );
    return () => controller.abort();
  }, [sessionId, preview]);

  if (result?.preview !== preview || result.sessionId !== sessionId)
    return (
      <p role="status" className="wb-preview-state">
        正在准备交互预览…
      </p>
    );
  if ("error" in result)
    return (
      <p role="alert" className="wb-preview-state">
        {result.error}
      </p>
    );
  return <HtmlFrame preview={preview} assets={result.assets} />;
}

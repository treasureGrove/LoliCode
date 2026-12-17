import { useEffect, useRef, useState } from "react";
import { SessionMarkdown } from "@/features/sessions/reader/SessionMarkdown";
import { agentFilesApi } from "@/lib/api/agent-files";
import { isPreviewImageUrl } from "./AgentImagePreview";

function resolveReference(file: string, reference: string) {
  if (/^(?:[\\/]|~[\\/]|[a-z]:[\\/])/i.test(reference)) return reference;
  const separator = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return file.slice(0, separator + 1) + reference.replace(/^(?:\.[\\/])+/, "");
}

function MarkdownImage({
  sessionId,
  path,
  alt,
}: {
  sessionId: string;
  path: string;
  alt: string;
}) {
  const [url, setUrl] = useState<string>();
  const placeholder = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let active = true;
    const load = () => {
      if (!active) return;
      void agentFilesApi.preview(sessionId, path).then(
        (preview) => {
          if (
            active &&
            preview.kind === "image" &&
            isPreviewImageUrl(preview.dataUrl)
          )
            setUrl(preview.dataUrl);
        },
        () => {},
      );
    };
    const node = placeholder.current;
    const observer =
      node && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              if (!entries.some((entry) => entry.isIntersecting)) return;
              observer?.disconnect();
              load();
            },
            { rootMargin: "160px" },
          )
        : undefined;
    if (observer && node) observer.observe(node);
    else load();
    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [sessionId, path]);
  return url ? (
    <img
      className="wb-file-markdown-image"
      src={url}
      alt={alt}
      decoding="async"
      onError={() => setUrl(undefined)}
    />
  ) : (
    <span ref={placeholder} title={path}>
      {alt || path}
    </span>
  );
}

export function AgentMarkdownPreview({
  sessionId,
  path,
  content,
  onOpenFile,
}: {
  sessionId: string;
  path: string;
  content: string;
  onOpenFile: (path: string, line?: number) => void;
}) {
  return (
    <SessionMarkdown
      className="wb-file-markdown"
      content={content}
      outputLinks
      renderLocalPath={(reference, label, line) => (
        <button
          type="button"
          className="wb-file-markdown-link"
          title={reference}
          onClick={() => onOpenFile(resolveReference(path, reference), line)}
        >
          {label ?? reference}
        </button>
      )}
      renderLocalImage={(reference, alt) => {
        const resolved = resolveReference(path, reference);
        return (
          <MarkdownImage
            key={resolved}
            sessionId={sessionId}
            path={resolved}
            alt={alt}
          />
        );
      }}
    />
  );
}

import { useContext, useEffect, useRef, useState } from "react";
import { ImageIcon } from "lucide-react";
import { ViewActivityContext } from "@/components/ViewActivityContext";
import { agentApi, type AgentNativeImagePreview } from "@/lib/api/agent";
import type { AgentImageAttachment } from "@/types/agent";
import { AgentAttachmentImage } from "./AgentAttachmentImage";

const pendingImages = new Set<() => Promise<void>>();
let activeImageReads = 0;

// Bound cold SDK processes even when a large history becomes visible at once.
function startPendingImages() {
  for (const load of pendingImages) {
    if (activeImageReads >= 2) break;
    pendingImages.delete(load);
    activeImageReads++;
    void load().finally(() => {
      activeImageReads--;
      startPendingImages();
    });
  }
}

export function isNativePreviewMediaType(
  value: unknown,
): value is AgentNativeImagePreview["mediaType"] {
  return ["image/png", "image/jpeg", "image/webp"].some(
    (mime) => mime === value,
  );
}

export function AgentNativeHistoryImage({
  sessionId,
  eventSeq,
  blockIndex,
  fileName,
  mediaType,
}: {
  sessionId: string;
  eventSeq: string;
  blockIndex: number;
  fileName: string;
  mediaType: AgentNativeImagePreview["mediaType"];
}) {
  const active = useContext(ViewActivityContext);
  const element = useRef<HTMLDivElement>(null);
  const failed = useRef(false);
  const [preview, setPreview] = useState<AgentImageAttachment>();
  useEffect(() => {
    const target = element.current;
    failed.current = false;
    setPreview(undefined);
    if (!target || !active) return;
    let cancel: (() => void) | undefined;
    let disposed = false;
    const show = () => {
      if (disposed || cancel || failed.current) return;
      let cancelled = false;
      const load = async () => {
        try {
          const image = await agentApi.readSessionNativeImage(
            sessionId,
            eventSeq,
            blockIndex,
          );
          if (cancelled) return;
          if (image.mediaType !== mediaType || !image.data) {
            failed.current = true;
            return;
          }
          const padding = image.data.endsWith("==")
            ? 2
            : Number(image.data.endsWith("="));
          setPreview({
            id: eventSeq + ":" + blockIndex,
            fileName,
            mime: image.mediaType,
            bytes: (image.data.length * 3) / 4 - padding,
            dataUrl: "data:" + image.mediaType + ";base64," + image.data,
          });
        } catch {
          if (!cancelled) failed.current = true;
        }
      };
      cancel = () => {
        cancelled = true;
        pendingImages.delete(load);
      };
      pendingImages.add(load);
      startPendingImages();
    };
    const hide = () => {
      if (disposed) return;
      cancel?.();
      cancel = undefined;
      setPreview(undefined);
    };
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            ([entry]) => {
              if (entry?.isIntersecting) show();
              else hide();
            },
            { rootMargin: "200px" },
          )
        : undefined;
    if (observer) observer.observe(target);
    else show();
    return () => {
      disposed = true;
      observer?.disconnect();
      cancel?.();
    };
  }, [active, sessionId, eventSeq, blockIndex, fileName, mediaType]);

  return (
    <div ref={element} className="my-2 h-24 w-40 max-w-full">
      {active && preview ? (
        <AgentAttachmentImage
          image={preview}
          buttonClassName="wb-message-image-preview h-full w-full"
          imageClassName="wb-message-image-preview__image h-full w-full"
          onError={() => {
            failed.current = true;
            setPreview(undefined);
          }}
        />
      ) : (
        <div
          className="wb-message-document h-full w-full"
          aria-label="消息中的图片引用"
        >
          <ImageIcon aria-hidden="true" />
          <span title={fileName}>{fileName}</span>
        </div>
      )}
    </div>
  );
}

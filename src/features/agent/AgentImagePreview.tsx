import { useRef, useState } from "react";
import { Maximize, Minus, Plus } from "lucide-react";

export const isPreviewImageUrl = (url: string | undefined): url is string =>
  /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|svg\+xml);base64,[a-z\d+/=\s]+$/i.test(
    url ?? "",
  );

export function AgentImagePreview({
  url,
  name,
}: {
  url?: string;
  name: string;
}) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [zoom, setZoom] = useState<number>();
  const [failed, setFailed] = useState(false);
  const drag = useRef<{ x: number; y: number; left: number; top: number }>();
  const viewport = useRef<HTMLDivElement>(null);
  const magnify = (factor: number) => {
    const fitted =
      size && viewport.current
        ? Math.min(
            1,
            Math.max(0, viewport.current.clientWidth - 24) / size.width,
          ) || 1
        : 1;
    setZoom((value) => Math.min(4, Math.max(0.1, (value ?? fitted) * factor)));
  };
  if (!isPreviewImageUrl(url) || failed)
    return <p role="alert">图片无法显示。</p>;
  return (
    <div className="wb-file-image">
      <div className="wb-file-preview-tools" role="group" aria-label="图片缩放">
        <span>{size ? size.width + " × " + size.height : ""}</span>
        <button
          type="button"
          aria-label="缩小图片"
          disabled={!size || zoom === 0.1}
          onClick={() => magnify(0.8)}
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          aria-label="图片原始大小"
          disabled={!size}
          onClick={() => setZoom(1)}
        >
          {zoom === undefined ? "适合宽度" : Math.round(zoom * 100) + "%"}
        </button>
        <button
          type="button"
          aria-label="放大图片"
          disabled={!size || zoom === 4}
          onClick={() => magnify(1.25)}
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          aria-label="图片适合宽度"
          aria-pressed={zoom === undefined}
          onClick={() => setZoom(undefined)}
        >
          <Maximize size={14} />
        </button>
      </div>
      <div
        className="wb-file-image-viewport"
        ref={viewport}
        tabIndex={0}
        aria-label="图片预览区域"
        data-zoomed={zoom !== undefined}
        onPointerDown={(event) => {
          if (zoom === undefined || event.button !== 0) return;
          const view = event.currentTarget;
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            left: view.scrollLeft,
            top: view.scrollTop,
          };
          view.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const { x, y, left, top } = drag.current;
          event.currentTarget.scrollTo(
            left + x - event.clientX,
            top + y - event.clientY,
          );
        }}
        onLostPointerCapture={() => {
          drag.current = undefined;
        }}
      >
        <img
          src={url}
          alt={name}
          draggable={false}
          decoding="async"
          style={
            zoom !== undefined && size
              ? { width: size.width * zoom, maxWidth: "none" }
              : undefined
          }
          onLoad={({ currentTarget }) => {
            const width = currentTarget.naturalWidth || currentTarget.clientWidth;
            const height =
              currentTarget.naturalHeight || currentTarget.clientHeight;
            if (width > 0 && height > 0) setSize({ width, height });
          }}
          onError={() => setFailed(true)}
        />
      </div>
    </div>
  );
}

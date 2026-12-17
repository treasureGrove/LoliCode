import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Loader2 } from "lucide-react";
import type {
  PDFDocumentProxy,
  PDFDocumentLoadingTask,
  RenderTask,
  TextLayer,
} from "pdfjs-dist";
import {
  agentDocumentsApi,
  type DocumentSection,
} from "@/lib/api/agent-documents";

const pdfError = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
type PageSize = { width: number; height: number };
type PdfSource = { document: PDFDocumentProxy; textLayer: typeof TextLayer };

function PdfStatus({
  loading,
  error,
  onCancel,
  onRetry,
}: {
  loading?: "加载" | "渲染";
  error: string | null;
  onCancel: () => void;
  onRetry: () => void;
}) {
  if (loading)
    return (
      <p role="status">
        <Loader2 size={14} className="animate-spin" />
        {loading === "加载" ? "正在加载 PDF…" : "正在渲染页面…"}
        <button type="button" onClick={onCancel}>
          取消{loading}
        </button>
      </p>
    );
  if (error)
    return (
      <p role="alert">
        {error}
        <button type="button" onClick={onRetry}>
          重试 PDF
        </button>
      </p>
    );
  return null;
}

function PdfSurface({
  pdf,
  pageNumber,
  zoom,
  onSize,
}: {
  pdf: PdfSource;
  pageNumber: number;
  zoom: number;
  onSize: (page: number, size: PageSize) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const textOverlay = useRef<HTMLDivElement>(null);
  const cancel = useRef(() => {});
  const [attempt, setAttempt] = useState(0);
  const [drawing, setDrawing] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    let render: RenderTask | undefined;
    let textLayer: TextLayer | undefined;
    let cleanup: (() => void) | undefined;
    setDrawing(true);
    setError(null);
    const stop = () => {
      if (disposed) return;
      disposed = true;
      render?.cancel();
      textLayer?.cancel();
    };
    cancel.current = () => {
      stop();
      setDrawing(false);
      setError("页面渲染已取消。");
    };
    void pdf.document
      .getPage(pageNumber)
      .then(async (page) => {
        cleanup = () => {
          page.cleanup();
        };
        const target = canvas.current;
        if (disposed || !target) return;
        const dimensions = page.getViewport({ scale: 96 / 72 });
        onSize(pageNumber, {
          width: dimensions.width,
          height: dimensions.height,
        });
        const scale = (zoom * 96) / 72;
        const display = page.getViewport({ scale });
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const pixels = display.width * display.height * ratio * ratio;
        const viewport =
          pixels > 12 * 1024 * 1024
            ? page.getViewport({
                scale: scale * Math.sqrt((12 * 1024 * 1024) / pixels),
              })
            : display;
        target.width = Math.ceil(viewport.width * ratio);
        target.height = Math.ceil(viewport.height * ratio);
        target.style.width = display.width + "px";
        target.style.height = display.height + "px";
        const overlay = textOverlay.current;
        overlay?.replaceChildren();
        render = page.render({
          canvas: target,
          viewport,
          transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          annotationMode: 0,
        });
        await render.promise;
        if (disposed) return;
        setDrawing(false);
        if (overlay && pdf.textLayer) {
          try {
            overlay.style.setProperty(
              "--total-scale-factor",
              String(display.scale * display.userUnit),
            );
            textLayer = new pdf.textLayer({
              textContentSource: page.streamTextContent(),
              container: overlay,
              viewport: display,
            });
            await textLayer.render();
          } catch {
            if (!disposed) overlay.replaceChildren();
          }
        }
      })
      .catch((cause) => {
        if (!disposed) setError("页面无法渲染：" + pdfError(cause));
      })
      .finally(() => {
        cleanup?.();
        if (!disposed) setDrawing(false);
      });
    return stop;
  }, [attempt, pdf, pageNumber, zoom, onSize]);
  return (
    <div className="agent-document-pdf">
      <PdfStatus
        loading={drawing ? "渲染" : undefined}
        error={error}
        onCancel={() => cancel.current()}
        onRetry={() => setAttempt((value) => value + 1)}
      />
      <div
        className="agent-document-pdf-surface"
        hidden={drawing || Boolean(error)}
      >
        <canvas ref={canvas} aria-label={"PDF 第 " + pageNumber + " 页"} />
        <div ref={textOverlay} className="agent-document-pdf-text-layer" />
      </div>
    </div>
  );
}

export function AgentPdfPreview({
  sessionId,
  path,
  pageNumber,
  revision,
  zoom,
  onNaturalWidth,
  sections,
  children,
}: {
  sessionId: string;
  path: string;
  pageNumber: number;
  revision: string;
  zoom: number;
  onNaturalWidth: (width: number) => void;
  sections?: readonly DocumentSection[];
  children?: ReactNode;
}) {
  const [pdf, setPdf] = useState<PdfSource | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [sizes, setSizes] = useState<Record<number, PageSize>>({});
  const cancel = useRef(() => {});
  const pages = useRef<HTMLDivElement>(null);
  const located = useRef<PdfSource | null>(null);
  const onSize = useCallback((number: number, size: PageSize) => {
    setSizes((current) => {
      const previous = current[number];
      return previous?.width === size.width && previous.height === size.height
        ? current
        : { ...current, [number]: size };
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    let task: PDFDocumentLoadingTask | undefined;
    setPdf(null);
    setSizes({});
    setLoading(true);
    setError(null);
    const stop = () => {
      if (disposed) return;
      disposed = true;
      void task?.destroy().catch(() => {});
    };
    cancel.current = () => {
      stop();
      setLoading(false);
      setError("PDF 加载已取消。");
    };
    void Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      agentDocumentsApi.pdf(sessionId, path, revision),
    ])
      .then(async ([pdfjs, worker, encoded]) => {
        if (disposed) return;
        if (encoded.length > 28 * 1024 * 1024)
          throw new Error("PDF 数据超过查看器限制。");
        const data = Uint8Array.from(atob(encoded), (character) =>
          character.charCodeAt(0),
        );
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        const base = import.meta.env.BASE_URL;
        task = pdfjs.getDocument({
          data,
          isEvalSupported: false,
          enableXfa: false,
          cMapUrl: base + "pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: base + "pdfjs/standard_fonts/",
          wasmUrl: base + "pdfjs/wasm/",
          useWorkerFetch: false,
          disableAutoFetch: true,
          disableRange: true,
          disableStream: true,
          stopAtErrors: true,
          maxImageSize: 16 * 1024 * 1024,
        });
        const document = await task.promise;
        if (!disposed) setPdf({ document, textLayer: pdfjs.TextLayer });
      })
      .catch((cause) => {
        if (!disposed) setError("PDF 无法显示：" + pdfError(cause));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return stop;
  }, [sessionId, path, revision, attempt]);

  const userScrolled = useRef(false);
  useEffect(() => {
    userScrolled.current = false;
    const stage = pages.current?.closest<HTMLElement>(".agent-document-stage");
    if (!stage) return;
    const markUserScroll = () => {
      userScrolled.current = true;
    };
    stage.addEventListener("wheel", markUserScroll, { passive: true });
    stage.addEventListener("pointerdown", markUserScroll, { passive: true });
    stage.addEventListener("keydown", markUserScroll);
    return () => {
      stage.removeEventListener("wheel", markUserScroll);
      stage.removeEventListener("pointerdown", markUserScroll);
      stage.removeEventListener("keydown", markUserScroll);
    };
  }, [pdf]);

  const targetSettled = Boolean(sizes[pageNumber]);
  useLayoutEffect(() => {
    if (!pdf || userScrolled.current) return;
    if (located.current === pdf && !targetSettled) return;
    located.current = pdf;
    if (pageNumber > 1) {
      pages.current
        ?.querySelector('[data-pdf-page="' + pageNumber + '"]')
        ?.scrollIntoView?.({ block: "start" });
    }
    if (targetSettled) {
      userScrolled.current = true;
    }
  }, [pdf, pageNumber, targetSettled]);

  useEffect(() => {
    if (
      !pdf ||
      !sections ||
      !pages.current ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const container = pages.current;
    const visible = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const number = Number((entry.target as HTMLElement).dataset.pdfPage);
          if (entry.isIntersecting) visible.add(number);
          else visible.delete(number);
        }
        setVisiblePages(new Set(visible));
      },
      {
        root: container.closest(".agent-document-stage"),
        rootMargin: "80px 0px",
      },
    );
    container
      .querySelectorAll("[data-pdf-page]")
      .forEach((node) => observer.observe(node));
    return () => {
      observer.disconnect();
      setVisiblePages(new Set());
    };
  }, [pdf, sections]);

  const activeSize = sizes[pageNumber];
  useEffect(() => {
    if (activeSize) onNaturalWidth(activeSize.width);
  }, [activeSize, onNaturalWidth]);

  const unavailable = (
    <div className="agent-document-pdf">
      <PdfStatus
        loading={loading ? "加载" : undefined}
        error={error}
        onCancel={() => cancel.current()}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    </div>
  );
  if (!sections)
    return (
      <>
        {pdf ? (
          <PdfSurface
            pdf={pdf}
            pageNumber={pageNumber}
            zoom={zoom}
            onSize={onSize}
          />
        ) : (
          unavailable
        )}
        {children}
      </>
    );
  return (
    <div className="agent-document-pdf-pages" ref={pages}>
      {sections.map((section, index) => {
        const number = index + 1;
        const active = number === pageNumber;
        const size = sizes[number] ?? activeSize;
        return (
          <article
            key={section.id}
            data-pdf-page={number}
            data-document-section={section.id}
            data-document-locator={section.id}
            className="agent-document-pdf-page"
            style={
              pdf
                ? {
                    minHeight: (size?.height ?? 1123) * zoom + 54,
                    minWidth: "max(100%, " + (size?.width ?? 0) * zoom + "px)",
                  }
                : undefined
            }
            hidden={!pdf && !active}
          >
            {pdf && (active || visiblePages.has(number)) && (
              <PdfSurface
                pdf={pdf}
                pageNumber={number}
                zoom={zoom}
                onSize={onSize}
              />
            )}
            {active && (
              <>
                {!pdf && unavailable}
                {children}
              </>
            )}
          </article>
        );
      })}
    </div>
  );
}

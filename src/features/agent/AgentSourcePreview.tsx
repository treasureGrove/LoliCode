import Prism from "prismjs";
import {
  Fragment,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  getHighlightLang,
  isHighlightLoaded,
  loadHighlight,
} from "@/features/chat-demo/services/markdown/highlight";
import { SessionCodeBlock } from "@/features/sessions/reader/SessionCodeBlock";
import { copyText } from "@/lib/clipboard";
import { toast } from "@/lib/toast";

const extensions: Readonly<Record<string, string>> = {
  cjs: "javascript",
  mjs: "javascript",
  cts: "typescript",
  mts: "typescript",
  jsonc: "json",
  bashrc: "bash",
  zshrc: "bash",
  ps1: "powershell",
  h: "c",
  hpp: "cpp",
  kts: "kotlin",
  markdown: "markdown",
  htm: "markup",
  svg: "markup",
};

function sourceLanguage(name: string) {
  const lower = name.toLowerCase();
  const extension = lower.slice(lower.lastIndexOf(".") + 1);
  return getHighlightLang(extensions[extension] ?? extension);
}

type SourcePart = { text: string; classes: string };

function sourceLines(code: string, grammar?: Prism.Grammar): SourcePart[][] {
  const lines: SourcePart[][] = [[]];
  function append(token: string | Prism.Token, classes = "") {
    if (typeof token !== "string") {
      const next = [classes, "token", token.type, token.alias ?? ""]
        .flat()
        .join(" ");
      for (const part of [token.content].flat()) append(part, next);
      return;
    }
    for (const [index, part] of token.split("\n").entries()) {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ text: part, classes });
    }
  }
  for (const token of grammar ? Prism.tokenize(code, grammar) : [code])
    append(token);
  return lines;
}

export function AgentSourcePreview({
  name,
  code,
  line,
}: {
  name: string;
  code: string;
  line?: number;
}) {
  const language = sourceLanguage(name);
  // Keep minified bundles and large generated files on the bounded plain-text
  // path so syntax parsing and thousands of line elements cannot stall the dock.
  const rich =
    code.length <= 160_000 && code.split("\n", 8_001).length <= 8_000;
  const ready = Boolean(language && rich && isHighlightLoaded(language));
  const [, refresh] = useReducer((value: number) => value + 1, 0);
  const [wrap, setWrap] = useState(true);
  const anchor = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!language || ready || !rich) return;
    let active = true;
    void loadHighlight(language).then(
      () => {
        if (active) refresh();
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [language, ready, rich]);
  useEffect(() => {
    anchor.current?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [code, line]);
  const lines = useMemo(
    () =>
      rich
        ? sourceLines(
            code,
            ready && language ? Prism.languages[language] : undefined,
          )
        : [],
    [code, language, ready, rich],
  );
  if (!rich) {
    return (
      <SessionCodeBlock
        className="wb-preview-source"
        code={code}
        language={language ?? undefined}
        sourceLine={line}
      />
    );
  }
  const copySource = async () => {
    try {
      await copyText(code);
      toast.success("已复制代码");
    } catch {
      toast.error("复制失败");
    }
  };
  return (
    <div className="wb-preview-source wb-file-source" data-wrap={wrap}>
      <div className="wb-file-preview-tools">
        <span>{language || "纯文本"}</span>
        <button
          type="button"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          自动换行
        </button>
        <button type="button" onClick={() => void copySource()}>
          复制代码
        </button>
      </div>
      <pre
        tabIndex={0}
        aria-label={language ? language + " 源码" : "纯文本内容"}
      >
        <code data-language={language ?? undefined}>
          {lines.map((parts, index) => {
            const number = index + 1;
            const selected = number === line;
            const Row = selected ? "mark" : "span";
            return (
              <Fragment key={number}>
                {index > 0 && "\n"}
                <Row
                  className={
                    selected
                      ? "wb-file-source-line wb-preview-source-line"
                      : "wb-file-source-line"
                  }
                  data-line={number}
                  data-source-line={selected ? number : undefined}
                  ref={selected ? anchor : undefined}
                >
                  {parts.map((part, offset) =>
                    part.classes ? (
                      <span key={offset} className={part.classes}>
                        {part.text}
                      </span>
                    ) : (
                      part.text
                    ),
                  )}
                </Row>
              </Fragment>
            );
          })}
        </code>
      </pre>
    </div>
  );
}

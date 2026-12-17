import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { TrendingUp } from "lucide-react";
import { AppPageHeader } from "@/app/shell/AppPageHeader";
import { settingsApi } from "@/lib/api/settings";
import { toast } from "@/lib/toast";
import {
  compareValue,
  valueSnapshot,
  valueSources,
  type ValueSource,
} from "@/lib/ai-value";
import "./ranking-value.css";

const points = compareValue(valueSnapshot.models);
const frontier = points
  .filter((point) => point.frontier)
  .sort((a, b) => a.cost - b.cost);
// Snapshot IDs begin with the canonical provider key used when merging sources.
const providerKey = (id: string) => id.split("-", 1)[0];
const providers = [
  ...new Set(
    points
      .filter((point) => !point.frontier)
      .map((point) => providerKey(point.id)),
  ),
].sort();
const providerColors = new Map(
  providers.map((provider, index) => [
    provider,
    `hsl(${Math.round((index * 137.508 + 205) % 360)} 62% 52%)`,
  ]),
);
const frontierLine = frontier
  .map((point) => `${point.cost},${100 - point.quality}`)
  .join(" ");
const ticks = [0, 25, 50, 75, 100];
const sourceEntries = Object.entries(valueSources) as [
  ValueSource,
  (typeof valueSources)[ValueSource],
][];

export function RankingValuePage() {
  const { t } = useTranslation("rankings");
  const [selectedId, setSelectedId] = useState(frontier[0]?.id);
  const tooltipId = useId();
  const [hovered, setHovered] = useState<{
    id: string;
    left: number;
    top: number;
  } | null>(null);
  const hoveredPoint = points.find((point) => point.id === hovered?.id);

  useEffect(() => {
    const dismiss = () => setHovered(null);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  function showTooltip(id: string, target: HTMLButtonElement) {
    const bounds = target.getBoundingClientRect();
    const left =
      bounds.right + 272 <= window.innerWidth - 16
        ? bounds.right + 12
        : bounds.left - 272;
    setHovered({
      id,
      left: Math.max(16, left),
      top: Math.max(16, Math.min(bounds.top, window.innerHeight - 150)),
    });
  }
  const selected = points.find((point) => point.id === selectedId);
  const methodologyTitle = t("value.methodologyTitle", "计算方法");

  return (
    <>
      <AppPageHeader
        title={t("value.title", "性价比")}
        subtitle={t("value.subtitle", "比较模型质量与相对成本")}
        icon={<TrendingUp size={20} />}
      />
      <main id="main-content" className="min-h-0 flex-1 overflow-y-auto">
        <div className="tai-settings-body lc-value-page">
          <section
            className="lc-value-card"
            aria-labelledby="value-chart-title"
          >
            <h2 id="value-chart-title">
              {t("value.chartTitle", "质量与成本")}
            </h2>
            <p className="text-sm text-fg-3">
              {t("value.chartSummary", {
                date: valueSnapshot.collectedAt,
                count: points.length,
                defaultValue:
                  "采集于 {{date}} · {{count}} 个跨来源模型 · 越靠左上越有优势",
              })}
            </p>
            <div
              className="lc-value-chart"
              aria-label={t("value.chartAriaLabel", "模型质量与成本散点图")}
            >
              <span className="lc-value-y-title">
                {t("value.qualityPercentile", "质量百分位")}
              </span>
              <div className="lc-value-plot">
                <div className="lc-value-favorable-region" aria-hidden="true" />
                <svg
                  className="lc-value-frontier-line"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <polyline
                    points={frontierLine}
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                {ticks.map((tick) => (
                  <div
                    key={tick}
                    className="lc-value-gridline"
                    style={{ bottom: `${tick}%` }}
                  >
                    <span>{tick}</span>
                  </div>
                ))}
                {ticks.map((tick) => (
                  <span
                    key={tick}
                    className="lc-value-x-tick"
                    style={{ left: `${tick}%` }}
                  >
                    {tick}
                  </span>
                ))}
                {[...points]
                  .sort((a, b) => Number(a.frontier) - Number(b.frontier))
                  .map((point) => (
                    <button
                      type="button"
                      key={point.id}
                      className="lc-value-point"
                      data-frontier={point.frontier}
                      aria-pressed={point.id === selectedId}
                      aria-label={t("value.pointLabel", {
                        name: point.name,
                        cost: point.cost.toFixed(1),
                        quality: point.quality.toFixed(1),
                        defaultValue:
                          "{{name}}，成本 {{cost}}，质量 {{quality}}",
                      })}
                      aria-describedby={
                        hovered?.id === point.id ? tooltipId : undefined
                      }
                      onMouseEnter={(event) =>
                        showTooltip(point.id, event.currentTarget)
                      }
                      onMouseLeave={() => setHovered(null)}
                      onFocus={(event) =>
                        showTooltip(point.id, event.currentTarget)
                      }
                      onBlur={() => setHovered(null)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") setHovered(null);
                      }}
                      onClick={() => setSelectedId(point.id)}
                      style={{
                        backgroundColor: point.frontier
                          ? undefined
                          : providerColors.get(providerKey(point.id)),
                        left: `${point.cost}%`,
                        bottom: `${point.quality}%`,
                      }}
                    />
                  ))}
              </div>
              <div className="lc-value-x-title">
                {t("value.costAxisTitle", "成本百分位 · 越低越便宜")}
              </div>
            </div>
            <p className="mb-3 text-xs text-fg-3">
              {t(
                "value.legend",
                "虚线连接性价比前沿 · 同厂商普通点同色 · 浅色区域为成本低于 50、质量高于 50",
              )}
            </p>
            <h3 className="mb-2 text-sm font-semibold">
              {t("value.frontierTitle", "性价比前沿")}
            </h3>
            <div className="flex flex-wrap gap-2">
              {frontier.map((point) => (
                <button
                  type="button"
                  className="lc-value-model"
                  key={point.id}
                  aria-pressed={point.id === selectedId}
                  onClick={() => setSelectedId(point.id)}
                >
                  {point.name}
                </button>
              ))}
            </div>
          </section>
          {selected && (
            <section
              className="lc-value-card"
              aria-label={t("value.modelDataLabel", "模型数据")}
              aria-live="polite"
            >
              <h2>{selected.name}</h2>
              <p className="text-sm text-fg-3">
                {t("value.modelSummary", {
                  quality: selected.quality.toFixed(1),
                  cost: selected.cost.toFixed(1),
                  coverage: selected.coverage,
                  total: sourceEntries.length,
                  defaultValue:
                    "质量 {{quality}} · 成本 {{cost}} · 覆盖 {{coverage}}/{{total}} 个来源",
                })}
              </p>
              <dl className="lc-value-measurements">
                {sourceEntries.map(([id, source]) => {
                  const row = selected.measurements[id];
                  return (
                    <div key={id}>
                      <dt>{source.name}</dt>
                      <dd>
                        {row ? (
                          <>
                            {t("value.measurementSummary", {
                              configuration: row.configuration,
                              score: row.score,
                              cost:
                                id === "arena"
                                  ? row.cost.toFixed(2)
                                  : row.cost.toPrecision(3),
                              defaultValue:
                                "{{configuration}} · 原始分 {{score}} · ${{cost}}",
                            })}
                            <br />
                            {t(`value.sourceCost.${id}`, source.cost)}
                          </>
                        ) : (
                          t("value.noData", "暂无这组数据")
                        )}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </section>
          )}
          <section className="lc-value-card" aria-label={methodologyTitle}>
            <h2>{methodologyTitle}</h2>
            <p className="text-sm leading-relaxed text-fg-2">
              {t(
                "value.methodologyOverview",
                "按模型和厂商合并，保留各来源成绩与成本配对的原始配置。每个来源先对成绩、成本分别排名，最低换算为 0、最高换算为 100，并列取平均名次。模型至少有两个来源，两个坐标分别取可用来源的等权平均。高亮点没有被成本更低或相同且质量更高或相同的模型支配，比较时至少一项需严格更优。",
              )}
            </p>
            <p className="mt-2 text-sm leading-relaxed text-fg-2">
              {t(
                "value.methodologyNotes",
                "成本百分位为 0 表示样本中的最低成本位置。AA 采用网页随附的模型样本，LiveBench 采用 2026-11-06 成绩及成本表，Arena 采用已公开的 Text 前沿模型和按美分显示的成本，可能并列。各来源任务和推理档位可能不同。页面使用采集快照。",
              )}
            </p>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
              {sourceEntries.map(([id, source]) => (
                <button
                  key={id}
                  type="button"
                  className="text-sm underline"
                  onClick={() =>
                    void settingsApi
                      .openExternal(source.url)
                      .catch(() =>
                        toast.error(
                          t("value.openSourceFailed", "无法打开来源页面"),
                        ),
                      )
                  }
                >
                  {source.name}
                </button>
              ))}
            </div>
          </section>
        </div>
      </main>
      {hovered &&
        hoveredPoint &&
        createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            className="rankings-chart-tooltip"
            style={{ left: hovered.left, top: hovered.top }}
          >
            <div className="rankings-chart-tooltip-title">
              <strong>{hoveredPoint.name}</strong>
            </div>
            <dl className="rankings-chart-tooltip-sources">
              <div>
                <dt>{t("value.costPercentile", "成本百分位")}</dt>
                <dd>{hoveredPoint.cost.toFixed(1)} / 100</dd>
              </div>
              <div>
                <dt>{t("value.qualityPercentile", "质量百分位")}</dt>
                <dd>{hoveredPoint.quality.toFixed(1)} / 100</dd>
              </div>
            </dl>
          </div>,
          document.body,
        )}
    </>
  );
}

export function RankingComingSoon({ title }: { title: string }) {
  const { t } = useTranslation("rankings");
  return (
    <>
      <AppPageHeader title={title} />
      <main
        id="main-content"
        className="grid min-h-0 flex-1 place-items-center text-fg-3"
      >
        {t("comingSoon", "敬请期待")}
      </main>
    </>
  );
}

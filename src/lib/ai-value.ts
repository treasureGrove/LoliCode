import snapshot from "./data/ai-value.json";

export const valueSources = {
  aa: {
    name: "Artificial Analysis",
    cost: "加权每任务成本",
    url: "https://artificialanalysis.ai/models?cost=cost-per-task&intelligence=artificial-analysis-intelligence-index",
  },
  livebench: {
    name: "LiveBench 2.0",
    cost: "每成功任务成本",
    url: "https://livebench.ai/",
    dataUrl: "https://livebench.ai/data/20261106/cost.csv",
  },
  arena: {
    name: "Arena Text",
    cost: "每任务成本中位数（公开前沿表）",
    url: "https://arena.ai/leaderboard/chat/text",
  },
} as const;
export type ValueSource = keyof typeof valueSources;
export type RankingsSection = "overview" | "strength" | "value" | "ability";

interface Measurement {
  score: number;
  cost: number;
  configuration: string;
  url: string;
}
export interface ValueModel {
  id: string;
  name: string;
  measurements: Partial<Record<ValueSource, Measurement>>;
}

export const valueSnapshot: { collectedAt: string; models: ValueModel[] } =
  snapshot;
const sources = Object.keys(valueSources) as ValueSource[];

function percentiles<T>(items: T[], value: (item: T) => number) {
  const sorted = [...items].sort((a, b) => value(a) - value(b));
  const ranks = new Map<T, number>();
  for (let start = 0; start < sorted.length; ) {
    let end = start + 1;
    while (end < sorted.length && value(sorted[end]) === value(sorted[start]))
      end++;
    const percentile =
      sorted.length === 1
        ? 50
        : (100 * (start + end - 1)) / (2 * (sorted.length - 1));
    for (const item of sorted.slice(start, end)) ranks.set(item, percentile);
    start = end;
  }
  return ranks;
}

export function compareValue(models: ValueModel[]) {
  const scales = sources.map((source) => {
    const cohort = models.filter((model) => model.measurements[source]);
    return {
      quality: percentiles(
        cohort,
        (model) => model.measurements[source]!.score,
      ),
      cost: percentiles(cohort, (model) => model.measurements[source]!.cost),
    };
  });

  const points = models.flatMap((model) => {
    const matching = scales.filter((scale) => scale.quality.has(model));
    if (matching.length < 2) return [];
    const quality =
      matching.reduce((sum, scale) => sum + scale.quality.get(model)!, 0) /
      matching.length;
    const cost =
      matching.reduce((sum, scale) => sum + scale.cost.get(model)!, 0) /
      matching.length;
    return [{ ...model, quality, cost, coverage: matching.length }];
  });

  return points.map((point) => ({
    ...point,
    frontier: !points.some(
      (other) =>
        other.cost <= point.cost &&
        other.quality >= point.quality &&
        (other.cost < point.cost || other.quality > point.quality),
    ),
  }));
}

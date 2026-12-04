import { z } from "zod";
import { type ChanLayer, chanLayer, chanOverlay } from "./chanlun-layers";
import { api } from "./task-data";

export type Side = "baseline" | "comparison";
export type RangeMode = "start" | "expand";
export const sides = ["baseline", "comparison"] as const;
export const names = { baseline: "基准", comparison: "对照" } as const;
const colors = { baseline: "#315c91", comparison: "#a64421" };
const day = z.iso.date();
export const source = z.object({
  taskId: z.string(),
  evidence: z.string(),
  source: z.string(),
  start: day,
  end: day,
  count: z.number().int(),
});
const bar = z.object({
  date: day,
  open: z.number(),
  close: z.number(),
  low: z.number(),
  high: z.number(),
  volume: z.number().nullable().default(null),
});
const panel = z.object({
  start: day,
  end: day,
  bars: z.array(bar).min(1),
  chart_layers: z.array(chanLayer),
  dataVersion: z.string(),
  sources: z.array(source).min(1),
});
const summary = z.object({
  start: day,
  end: day,
  status: z.string(),
  level: z.number(),
  availableAt: day.nullable(),
  confirmedAt: day.nullable(),
  revisionAvailableAt: day.nullable(),
  basis: z.record(z.string(), z.string()),
  points: z.array(z.object({ date: day, price: z.number() })),
});
export const comparisonResult = z.object({
  mode: z.enum(["start", "expand"]),
  asOf: day,
  symbol: z.string(),
  priceBasis: z.string(),
  ruleVersion: z.string(),
  commonStart: day,
  commonEnd: day,
  baseline: panel,
  comparison: panel,
  diff: z.object({
    counts: z.object({ added: z.number(), removed: z.number(), changed: z.number(), unchanged: z.number() }),
    items: z.array(
      z.object({
        change: z.enum(["added", "removed", "changed"]),
        group: chanLayer.shape.group,
        label: z.string(),
        before: summary.nullable(),
        after: summary.nullable(),
        fields: z.array(z.string()),
      }),
    ),
  }),
});
export type ComparisonResult = z.infer<typeof comparisonResult>;
export type CompareSource = z.infer<typeof source>;
export type Summary = z.infer<typeof summary>;
export const sourcesResult = z.object({ sources: z.array(source) });

export function rangeDates(dates: string[], asOf: string) {
  return [...new Set(dates.filter((day) => day <= asOf))].sort();
}

export function comparisonStart(mode: RangeMode, days: string[], baseStart: string, extra?: CompareSource) {
  if (mode === "expand") return extra?.start ?? days[0] ?? "";
  const later = days.filter((day) => day > baseStart);
  return later[Math.floor(later.length / 3)] ?? "";
}

export function comparePath(
  taskId: string,
  evidence: string,
  asOf: string,
  mode: RangeMode,
  start: string,
  baselineStart: string,
  extra?: CompareSource,
) {
  const params = new URLSearchParams({ evidence, asOf, mode, start, baselineStart });
  if (mode === "expand" && extra) {
    params.set("rangeTask", extra.taskId);
    params.set("rangeEvidence", extra.evidence);
  }
  return `${api}/${encodeURIComponent(taskId)}/chanlun/compare?${params}`;
}

/** Each side retains the original anchors, even when its IDs and prices match the other side. */
export function rangeOverlay(layer: ChanLayer, side: Side) {
  const overlay = chanOverlay(layer);
  const color = colors[side],
    base = side === "baseline";
  const width = layer.group === "segments" ? 2.5 : 1.5;
  const evidence = `${side}/${layer.id}`;
  return {
    evidence,
    overlay: {
      ...overlay,
      id: evidence,
      zLevel: (overlay.zLevel ?? 0) + (base ? 0 : 1),
      extendData:
        layer.kind === "point"
          ? { label: `${base ? "基" : "对"}·${overlay.extendData}`, below: !base }
          : overlay.extendData,
      styles: {
        ...overlay.styles,
        line: {
          ...overlay.styles?.line,
          color,
          size: width + (base ? 2 : 0),
          dashedValue: base ? [8, 4] : [3, 3],
        },
        rect: { ...overlay.styles?.rect, borderColor: color, color: `${color}15`, borderSize: base ? 3 : 1 },
        text: { ...overlay.styles?.text, backgroundColor: color },
        circle: { ...overlay.styles?.circle, color },
      },
    },
  };
}

import type { OverlayCreate } from "klinecharts";
import { z } from "zod";
import { overlays, studyMarker } from "./chart-layers";

export const layerGroups = [
  "merged_bars",
  "fractals",
  "strokes",
  "segments",
  "centers",
  "relations",
  "moves",
  "divergences",
  "signals",
] as const;
export type ChanGroup = (typeof layerGroups)[number];
export const groupLabels: Record<ChanGroup, string> = {
  merged_bars: "合并 K 线",
  fractals: "分型标记",
  strokes: "笔",
  segments: "线段",
  centers: "中枢区间",
  relations: "中枢关系",
  moves: "走势",
  divergences: "背驰",
  signals: "买卖点",
};
const date = z.iso.date();
export const chanLayer = z.object({
  id: z.string(),
  group: z.enum(layerGroups),
  kind: z.enum(["point", "line", "zone"]),
  label: z.string(),
  level: z.number(),
  status: z.string(),
  points: z.array(z.object({ date, price: z.number().positive() })),
  endpointAt: date,
  availableAt: date.nullable(),
  confirmedAt: date.nullable(),
  revisionAvailableAt: date.nullable(),
  revision: z.number(),
  ruleIds: z.array(z.string()),
  parentIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  invalidation: z.string().nullable(),
  nestedIds: z.array(z.string()).default([]),
  basis: z.record(z.string(), z.string()),
});
export type ChanLayer = z.infer<typeof chanLayer>;
export const statusLabel = (status: string) =>
  ({ confirmed: "已确认", candidate: "候选", revoked: "已撤销", unknown: "证据不足",
    unresolved: "待裁决", interrupted: "已中断", observed: "已观察" })[status] ?? status;

const colors: Record<ChanGroup, string> = {
  merged_bars: "#758279",
  fractals: "#3264a0",
  strokes: "#2e607e",
  segments: "#974f31",
  centers: "#637a42",
  relations: "#637a42",
  moves: "#705891",
  divergences: "#935b2b",
  signals: "#803e66",
};
export function chanOverlay(layer: ChanLayer): OverlayCreate {
  const color = colors[layer.group];
  const candidate = layer.status !== "confirmed";
  return {
    id: layer.id,
    name: { point: studyMarker.name, line: overlays.segment, zone: overlays.rectangle }[layer.kind],
    groupId: "method-evidence",
    lock: true,
    zLevel: { zone: 0, line: 10, point: 20 }[layer.kind],
    extendData: (candidate ? `${statusLabel(layer.status)}·` : "") + layer.label,
    points: layer.points.map((p) => ({ timestamp: Date.parse(`${p.date}T00:00:00+08:00`), value: p.price })),
    styles: {
      line: { color, size: layer.group === "segments" ? 3 : 1.5, style: candidate ? "dashed" : "solid" },
      text: { backgroundColor: color },
      circle: { color },
      rect: { borderColor: color, color: `${color}20`, borderStyle: candidate ? "dashed" : "solid" },
    },
  };
}

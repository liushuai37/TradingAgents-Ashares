import type { OverlayCreate } from "klinecharts";
import { METHOD_RESULT, type MethodResult } from "../../src/methods/contract";
import type { ExtensionSnapshot, PriceSeries } from "../../src/web/evidence";
import { savedOverlay, studyMarker } from "./chart-layers";

export function methodResult(item: ExtensionSnapshot) {
  if (item.tool !== "analyze_chan" && item.tool !== "analyze_dragon") return;
  const parsed = METHOD_RESULT.safeParse(item.payload);
  if (parsed.success) return parsed.data;
}
export function methodForSeries(
  item: ExtensionSnapshot,
  series: Pick<PriceSeries, "evidence" | "symbol" | "asOf" | "priceBasis">,
) {
  if (!item.inputs.includes(series.evidence)) return;
  const result = methodResult(item);
  if (
    result &&
    result.symbol === series.symbol &&
    result.priceBasis === series.priceBasis &&
    result.evidenceIds.includes(series.evidence)
  )
    return result;
}
export type Study = { evidence: string; result: MethodResult };
export function methodOverlay(layer: MethodResult["overlays"][number], evidence: string): OverlayCreate {
  return {
    ...savedOverlay({
      id: `study-${evidence}-${layer.id}`,
      type: ({ point: "note", line: "segment", zone: "rectangle" } as const)[layer.kind],
      label: layer.label,
      points: layer.points,
      visible: true,
    }),
    ...(layer.kind === "point" && { name: studyMarker.name }),
    groupId: "method-evidence",
  };
}

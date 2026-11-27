import type { Bar } from "./evidence-bars";

export const basisLabels = { raw: "原始价格", qfq: "前复权", hfq: "后复权" };
export type Basis = keyof typeof basisLabels;
function factor(bar?: Bar) {
  const value = bar?.adjFactor;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
export function availableBases(bars: Bar[], basis: string | null): Basis[] {
  if (basis !== "unadjusted" || !bars.some((bar) => factor(bar) !== null)) return ["raw"];
  return factor(bars.at(-1)) === null ? ["raw", "hfq"] : ["raw", "qfq", "hfq"];
}
export function adjustBars(bars: Bar[], basis: Basis): Bar[] {
  if (basis === "raw") return bars;
  const denominator = basis === "hfq" ? 1 : factor(bars.at(-1));
  return bars.map((bar) => {
    const multiplier = factor(bar);
    const price = (value: number | null) =>
      value === null || multiplier === null || denominator === null
        ? null
        : value * (multiplier / denominator);
    return {
      ...bar,
      open: price(bar.open),
      high: price(bar.high),
      low: price(bar.low),
      close: price(bar.close),
    };
  });
}

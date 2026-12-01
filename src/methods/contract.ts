import { z } from "zod";
import { isCalendarDate } from "../contracts/dates.js";

const date = z.string().refine(isCalendarDate);
const evidenceIds = z.array(z.string().min(1)).min(1);
const point = z.object({ date, price: z.number().positive() });
const overlay = z
  .object({
    id: z.string(),
    kind: z.enum(["point", "line", "zone"]),
    label: z.string(),
    points: z.array(point).min(1).max(2),
    confirmedAt: date,
    evidenceIds,
  })
  .refine(
    (o) => o.points.length === (o.kind === "point" ? 1 : 2) && o.points.every((p) => p.date <= o.confirmedAt),
  );
const signal = z
  .object({
    id: z.string(),
    label: z.string(),
    date,
    confirmedAt: date,
    direction: z.enum(["bullish", "bearish", "neutral"]),
    invalidation: z.string().min(1),
    evidenceIds,
  })
  .refine((s) => s.date <= s.confirmedAt);
export const METHOD_RESULT = z
  .object({
    method: z.enum(["chan-theory", "dragon-tiger"]),
    version: z.enum(["1.0.0", "2.0.0"]),
    symbol: z.string(),
    asOf: date,
    period: z.literal("1d"),
    priceBasis: z.string().nullable(),
    evidenceIds,
    summary: z.string(),
    notes: z.array(z.string()),
    overlays: z.array(overlay),
    signals: z.array(signal),
    details: z.record(z.string(), z.json()),
  })
  .refine((result) => {
    if (result.method === "dragon-tiger" && result.version !== "1.0.0") return false;
    const available = new Set(result.evidenceIds);
    return [...result.overlays, ...result.signals].every(
      (item) => item.confirmedAt <= result.asOf && item.evidenceIds.every((id) => available.has(id)),
    );
  });
export type MethodResult = z.infer<typeof METHOD_RESULT>;
export type Overlay = z.infer<typeof overlay>;
export type Signal = z.infer<typeof signal>;
export type Point = z.infer<typeof point>;
export type MethodBar = { date: string; high: number | null; low: number | null; close: number | null };
export type MethodInput = {
  symbol: string;
  asOf: string;
  priceBasis: string | null;
  evidenceIds: string[];
  bars: readonly MethodBar[];
};
export function visibleBars(input: MethodInput) {
  if (!isCalendarDate(input.asOf)) throw Error("研究截止日期无效。");
  const bars = input.bars.filter((b) => b.date <= input.asOf);
  let prev = "";
  for (const bar of bars) {
    if (!isCalendarDate(bar.date) || bar.date <= prev) throw Error("日线日期必须唯一、有效且递增。");
    checkPrices(bar);
    prev = bar.date;
  }
  return bars;
}
function checkPrices(bar: MethodBar) {
  const range = [bar.low, bar.high, bar.close].filter((p) => p !== null);
  if (range.some((x) => !Number.isFinite(x) || x <= 0)) throw Error("日线价格无效。");
  if (bar.high !== null && bar.low !== null && bar.high < bar.low) throw Error("日线高低价顺序无效。");
}
export function resultHeader(method: MethodResult["method"], input: MethodInput) {
  return {
    method,
    version: "1.0.0" as const,
    symbol: input.symbol,
    asOf: input.asOf,
    period: "1d" as const,
    priceBasis: input.priceBasis,
    evidenceIds: input.evidenceIds,
  };
}

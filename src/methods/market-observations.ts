import { z } from "zod";
import { isCalendarDate } from "../contracts/dates.js";
import type { ComparisonResult } from "../data/ashares/comparison-contract.js";
import type { MarketStudy } from "../data/ashares/market.js";

const day = z.string().refine(isCalendarDate);
const observation = z.object({
  date: day,
  label: z.string(),
  detail: z.string(),
  value: z.number().nullable(),
  unit: z.string(),
  direction: z.enum(["bullish", "bearish", "neutral"]),
  active: z.boolean(),
});
type Observation = z.infer<typeof observation>;
export const MARKET_METHOD = z.object({
  method: z.enum(["leader-stock", "limit-sentiment", "sector-rotation"]),
  version: z.literal("1.0.0"),
  symbol: z.string(),
  asOf: day,
  period: z.literal("1d"),
  evidenceIds: z.array(z.string()),
  summary: z.string(),
  coverage: z.string(),
  observations: z.array(observation),
  signals: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      direction: z.enum(["bullish", "bearish", "neutral"]),
      date: day,
      confirmedAt: day,
      invalidation: z.string(),
      evidenceIds: z.array(z.string()),
    }),
  ),
});
export type MarketMethod = z.infer<typeof MARKET_METHOD>;
export const BOARD_TAPE = z.object({
  source: z.string(),
  symbol: z.string(),
  from: day,
  asOf: day,
  truncated: z.boolean(),
  events: z.array(
    z.object({
      date: day,
      type: z.enum(["U", "Z", "D"]),
      close: z.number().nullable(),
      opened: z.number().int().nonnegative().nullable(),
      streak: z.number().int().nonnegative().nullable(),
      firstTime: z.string().nullable(),
      lastTime: z.string().nullable(),
    }),
  ),
});
export type BoardTape = z.infer<typeof BOARD_TAPE>;
export function leadingStock(
  data: ComparisonResult,
  dates: readonly string[],
  volumes: readonly (number | null)[],
): Observation[] {
  const volume = new Map(dates.map((date, i) => [date, volumes[i] ?? null]));
  return data.points
    .filter((p) => p.date >= data.baseDate)
    .map((p) => {
      const diff = p.stockPct !== null && p.industryPct !== null ? p.stockPct - p.industryPct : null;
      const market = p.stockPct !== null && p.benchmarkPct !== null ? p.stockPct - p.benchmarkPct : null;
      const vol = volume.get(p.date);
      const active = diff !== null && market !== null && diff > 0 && market > 0 && vol != null && vol > 0;
      const label = active
        ? "双基准领先"
        : diff === null || market === null || vol == null
          ? "覆盖不足"
          : "未满足领先条件";
      return {
        date: p.date,
        label,
        detail: `相对${data.industry.name} ${format(diff)} 个百分点，相对市场 ${format(market)} 个百分点，成交量 ${vol ?? "未知"} 股。`,
        value: diff,
        unit: "百分点",
        direction: active ? "bullish" : "neutral",
        active,
      };
    });
}
function format(value: number | null) {
  return value === null ? "未知" : value.toFixed(2);
}
export function rotationDays(study: Extract<MarketStudy, { kind: "rotation" }>): Observation[] {
  return study.data.days.map((row) => {
    const names = row.top.map((i) => study.data.sectors[i]?.name).join("、");
    const rate = row.replacementPct;
    const label =
      rate === null ? "比较基准不足" : rate >= 60 ? "前五切换" : rate <= 20 ? "前五延续" : "局部分化";
    return {
      date: row.date,
      label,
      detail: `当日前五 ${names || "覆盖不足"}。更换率 ${format(rate)}%，行业涨跌差 ${format(row.dispersionPp)} 个百分点。`,
      value: rate,
      unit: "%",
      direction: "neutral",
      active: rate !== null,
    };
  });
}
export function boardDays(study: Extract<MarketStudy, { kind: "breadth" }>, tape: BoardTape): Observation[] {
  const events = new Map(tape.events.map((e) => [e.date, e]));
  return study.data.points.map((p) => {
    const e = events.get(p.date);
    const label = !e
      ? "未检出披露"
      : e.type === "D"
        ? "跌停"
        : e.type === "Z"
          ? "炸板"
          : e.opened !== null && e.opened > 0
            ? "开板后回封"
            : e.streak === 1
              ? "首板"
              : e.streak !== null && e.streak > 1
                ? "连板"
                : "收盘涨停";
    const pct = p.stats?.advancePct ?? null;
    const state = pct === null ? "未知" : pct >= 60 ? "偏强" : pct <= 40 ? "偏弱" : "分化";
    return {
      date: p.date,
      label,
      detail: `市场上涨占比 ${format(pct)}%（${state}）。${e ? `封板时间 ${e.firstTime ?? "未知"} 至 ${e.lastTime ?? "未知"}，开板 ${e.opened ?? "未知"} 次，连板 ${e.streak ?? "未知"} 板。` : "该日未见该股的榜单记录。"}`,
      value: pct,
      unit: "%",
      direction: e?.type === "U" ? "bullish" : e?.type === "D" ? "bearish" : "neutral",
      active: !!e,
    };
  });
}
export function marketResult(
  method: MarketMethod["method"],
  symbol: string,
  asOf: string,
  observations: Observation[],
  evidenceIds: string[],
  coverage: string,
  invalidation: string,
): MarketMethod {
  if (observations.some((row) => row.date > asOf)) throw Error("研究观测超出截止日。");
  const signals = observations
    .filter((r) => r.active)
    .map((r) => ({
      id: method + "-" + r.date,
      label: r.label,
      direction: r.direction,
      date: r.date,
      confirmedAt: r.date,
      invalidation,
      evidenceIds,
    }));
  const last = observations.at(-1);
  const summary = last ? `${last.date} ${last.label}。${last.detail}` : "研究区间缺少可用观测。";
  return {
    method,
    version: "1.0.0",
    period: "1d",
    symbol,
    asOf,
    evidenceIds,
    summary,
    coverage,
    signals,
    observations,
  };
}

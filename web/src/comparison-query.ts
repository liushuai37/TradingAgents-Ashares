import { addDays, daysBetween, isCalendarDate } from "../../src/contracts/dates";
import type { ComparisonQuery, ComparisonResult } from "../../src/data/ashares/comparison";
import { instrumentCodes } from "../../src/data/ashares/symbols";
import { lastSymbol } from "./instrument-selection";
import type { ResearchInput } from "./task-data";

export type SavedComparison = { snapshotId: string; comparison: ComparisonResult };

function liveWindow(today: string, linkedFrom = "", linkedDate = today) {
  const asOf = isCalendarDate(linkedDate) ? [today, linkedDate].sort()[0] : today;
  let from = addDays(asOf, -29);
  if (isCalendarDate(linkedFrom) && linkedFrom < asOf) {
    from = addDays(asOf, -Math.min(365, daysBetween(linkedFrom, asOf)));
  }
  return { from, asOf };
}

function stockForComparison(linked = "", fallback = "600519.SH") {
  const code = linked.toUpperCase();
  return instrumentCodes.stock.test(code) ? code : fallback;
}

export function comparisonDraft(
  mode: ComparisonQuery["mode"],
  today: string,
  route = new URLSearchParams(),
): ComparisonQuery {
  if (mode === "offline") {
    return { mode, symbol: "600519.SH", benchmark: "000300.SH", from: "2026-11-16", asOf: "2026-11-20" };
  }
  const linked = Object.fromEntries(route);
  const symbol = stockForComparison(linked.symbol, lastSymbol("stock"));
  return { mode, symbol, benchmark: "000300.SH", ...liveWindow(today, linked.from, linked.asOf) };
}

export function comparisonPath(query: ComparisonQuery) {
  const { mode, symbol, from, asOf, benchmark, industry } = query;
  const params = new URLSearchParams({ mode, symbol, from, asOf, benchmark });
  if (industry) params.set("industry", industry);
  return `/api/data/ashares/comparison?${params}`;
}

export function comparisonResearch({ comparison, snapshotId }: SavedComparison): ResearchInput {
  const { query, industry, baseDate, endDate } = comparison;
  return {
    mode: query.mode,
    symbol: query.symbol,
    date: query.asOf,
    comparisonId: snapshotId,
    question: `请用本次已保存的区间对比，分析 ${query.symbol} 从 ${baseDate} 至 ${endDate} 相对行业指数 ${industry.code} 和市场指数 ${query.benchmark} 的表现，说明数据口径、缺口并引用证据。`,
  };
}

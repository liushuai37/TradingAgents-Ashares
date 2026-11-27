import { daysBetween } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { planDataset } from "./catalog.js";
import { loadComparisonMarket, syntheticComparison } from "./comparison-data.js";
import type { TushareOptions } from "./tushare.js";

export type ComparisonQuery = {
  mode: "offline" | "tushare";
  symbol: string;
  from: string;
  asOf: string;
  benchmark: string;
  industry?: string;
};

export type ComparisonIndustry = { code: string; name: string; selection: "historical" | "manual" };
export type ComparisonRawPoint = {
  date: string;
  stockClose: number | null;
  adjFactor: number | null;
  industryClose: number | null;
  benchmarkClose: number | null;
};
export type ComparisonPoint = ComparisonRawPoint & {
  stockPct: number | null;
  industryPct: number | null;
  benchmarkPct: number | null;
};
export type ComparisonResult = {
  query: ComparisonQuery;
  source: string;
  industry: ComparisonIndustry;
  baseDate: string;
  endDate: string;
  points: ComparisonPoint[];
  summary: {
    stockPct: number;
    industryPct: number;
    benchmarkPct: number;
    excessIndustryPp: number;
    excessBenchmarkPp: number;
  };
  notes: string[];
};
export type ComparisonMarket = { source: string; industry: ComparisonIndustry; raw: ComparisonRawPoint[] };

function normalize(input: ComparisonQuery): ComparisonQuery {
  const query = {
    ...input,
    symbol: input.symbol.trim().toUpperCase(),
    benchmark: input.benchmark.trim().toUpperCase(),
  };
  if (query.industry !== undefined) query.industry = query.industry.trim().toUpperCase();
  if (query.mode !== "offline" && query.mode !== "tushare")
    throw new DataError("invalid", "请选择有效的行情来源。", { source: "比较研究" });
  const dates = { from: query.from, to: query.asOf, asOf: query.asOf };
  planDataset("daily", { ...dates, symbol: query.symbol });
  planDataset("index_daily", { ...dates, symbol: query.benchmark });
  if (query.industry !== undefined) planDataset("sw_daily", { ...dates, symbol: query.industry });
  if (daysBetween(query.from, query.asOf) > 365)
    throw new DataError("invalid", "比较区间最多覆盖 366 个自然日。", { source: "比较研究" });
  return query;
}

type Common = { stockClose: number; adjFactor: number; industryClose: number; benchmarkClose: number };
function common(point: ComparisonRawPoint): point is ComparisonRawPoint & Common {
  return (
    point.stockClose !== null &&
    point.adjFactor !== null &&
    point.industryClose !== null &&
    point.benchmarkClose !== null
  );
}

function change(value: number, base: number): number;
function change(value: number | null, base: number): number | null;
function change(value: number | null, base: number) {
  if (value === null) return null;
  const result = ((value - base) / base) * 100;
  if (!Number.isFinite(result))
    throw new DataError("unavailable", "价格或复权因子超出可计算范围。", { source: "比较研究" });
  return result;
}

function adjusted(point: ComparisonRawPoint) {
  return point.stockClose === null || point.adjFactor === null ? null : point.stockClose * point.adjFactor;
}

function compare(query: ComparisonQuery, { source, industry, raw }: ComparisonMarket): ComparisonResult {
  const valid = raw.filter(common);
  const first = valid[0];
  const last = valid.at(-1);
  if (!first || !last || first.date === last.date)
    throw new DataError("no_data", "所选区间缺少两个三方行情与复权因子均有效的交易日，请调整日期或基准。", {
      source,
    });

  const baseStock = first.stockClose * first.adjFactor;
  const points = raw.map((point) => {
    if (point.date < first.date || point.date > last.date)
      return { ...point, stockPct: null, industryPct: null, benchmarkPct: null };
    return {
      ...point,
      stockPct: change(adjusted(point), baseStock),
      industryPct: change(point.industryClose, first.industryClose),
      benchmarkPct: change(point.benchmarkClose, first.benchmarkClose),
    };
  });

  const stockPct = change(last.stockClose * last.adjFactor, baseStock);
  const industryPct = change(last.industryClose, first.industryClose);
  const benchmarkPct = change(last.benchmarkClose, first.benchmarkClose);
  const notes = [
    "个股区间涨跌幅按收盘价×当日复权因子相对基日计算。行业与市场指数使用收盘点位，分红处理取决于各指数口径。超额为涨跌幅之差，单位为百分点。",
    `采用三方均有有效观测的首末交易日。返回的 ${raw.length} 个日期中，${valid.length} 个具有完整观测。缺值留空。`,
    industry.selection === "manual"
      ? "手选行业是固定比较基准，个股的历史归属未经核实。"
      : "按区间内持续有效的申万一级归属选取行业。",
  ];
  if (query.mode === "offline") notes.push("全部行情与行业归属均为离线合成样本，仅用于演示计算。");
  else notes.push("历史日期按供应商此次返回的价格、因子和分类记录还原，数据可能事后修订。");
  return {
    query,
    source,
    industry,
    baseDate: first.date,
    endDate: last.date,
    points,
    summary: {
      stockPct,
      industryPct,
      benchmarkPct,
      excessIndustryPp: stockPct - industryPct,
      excessBenchmarkPp: stockPct - benchmarkPct,
    },
    notes,
  };
}

export async function queryComparison(
  input: ComparisonQuery,
  options: TushareOptions & { signal?: AbortSignal } = {},
): Promise<ComparisonResult> {
  const query = normalize(input);
  const market =
    query.mode === "offline" ? syntheticComparison(query) : await loadComparisonMarket(query, options);
  return compare(query, market);
}

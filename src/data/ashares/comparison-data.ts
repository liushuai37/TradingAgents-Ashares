import { addDays, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { planDataset } from "./catalog.js";
import type { ComparisonIndustry, ComparisonMarket, ComparisonQuery } from "./comparison.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { SAMPLE } from "./sample.js";
import { instrumentCodes } from "./symbols.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

type Options = TushareOptions & { signal?: AbortSignal };
type Row = Record<string, Cell>;

function malformed() {
  return new DataError("unavailable", "供应商返回的比较行情有重复或无效观测。", { source: "Tushare" });
}
function industryRequired() {
  return new DataError("invalid", "无法核实整个区间的唯一申万一级归属，请手动选择行业指数作为固定基准。", {
    source: "Tushare",
    code: "industry_required",
  });
}
function isoDay(cell: unknown) {
  if (typeof cell !== "string" || !/^\d{8}$/.test(cell)) return null;
  const date = `${cell.slice(0, 4)}-${cell.slice(4, 6)}-${cell.slice(6)}`;
  return isCalendarDate(date) ? date : null;
}
async function records(
  method: string,
  params: Record<string, string | number>,
  fields: string[],
  options: Options,
) {
  const raw = await requestTushareTable(method, params, fields, options, options.signal);
  const batch = parseRecords(method, raw, fields);
  // These calls are restricted to a single stock / index, at most one year of dailies.
  // Never draw a complete interval or membership conclusion from a truncated response.
  if (batch.more || (method === "index_member_all" && batch.records.length >= 2000))
    throw new DataError("unavailable", "供应商只返回了部分记录，请缩短区间或手动指定行业。", {
      source: "Tushare",
      code: "partial_table",
    });
  return batch.records;
}

function parseRecords(method: string, raw: unknown, fields: string[]) {
  try {
    return readTushareTable(raw, fields);
  } catch (error) {
    if (method === "index_member_all" && error instanceof DataError) throw industryRequired();
    throw error;
  }
}

type Membership = { code: string; name: string; from: string; end: string };

function membershipEnd(row: Row) {
  if (row.out_date !== null && row.out_date !== "") return isoDay(row.out_date);
  return row.is_new === "Y" ? "9999-12-31" : null;
}
function intervalDuring(row: Row, query: ComparisonQuery) {
  const from = isoDay(row.in_date);
  if (from && from > query.asOf) return null;
  const end = membershipEnd(row);
  if (end && end <= query.from) return null;
  if (!from || !end || end <= from) throw industryRequired();
  return { from, end: end > query.asOf ? addDays(query.asOf, 1) : end };
}
function membership(row: Row, query: ComparisonQuery): Membership | null {
  if (row.ts_code !== query.symbol) return null;
  const interval = intervalDuring(row, query);
  if (!interval) return null;
  if (typeof row.l1_code !== "string" || !instrumentCodes.industry.test(row.l1_code))
    throw industryRequired();
  return {
    code: row.l1_code,
    name: typeof row.l1_name === "string" && row.l1_name ? row.l1_name : row.l1_code,
    ...interval,
  };
}

// With sorted intervals, pick the furthest-reaching record available at each uncovered date.
// Only disclose removals effective by the research cutoff.
function coveragePeriods(spans: Membership[], query: ComparisonQuery) {
  const periods: { from: string; toExclusive: string | null }[] = [];
  let cursor = query.from;
  let i = 0;
  while (cursor <= query.asOf) {
    let best: Membership | undefined;
    let span = spans[i];
    while (span && span.from <= cursor) {
      if (span.end > (best?.end ?? cursor)) best = span;
      span = spans[++i];
    }
    if (!best) throw industryRequired();
    cursor = best.end;
    periods.push({ from: best.from, toExclusive: cursor <= query.asOf ? cursor : null });
  }
  return periods;
}

// out_date is the removal date. Gaps, overlapping sectors and missing effective dates require manual selection.
function resolveMembership(query: ComparisonQuery, rows: Row[]): ComparisonIndustry {
  const intervals = rows
    .map((r) => membership(r, query))
    .filter((span): span is Membership => span !== null)
    .sort((a, b) => a.from.localeCompare(b.from));
  const first = intervals[0];
  if (!first || intervals.some((span) => span.code !== first.code)) throw industryRequired();
  return {
    selection: "historical",
    code: first.code,
    name: first.name,
    membershipSource: "index_member_all",
    periods: coveragePeriods(intervals, query),
  };
}

async function industryFor(query: ComparisonQuery, options: Options): Promise<ComparisonIndustry> {
  if (query.industry) return { code: query.industry, name: query.industry, selection: "manual" };
  const fields = ["ts_code", "l1_code", "l1_name", "in_date", "out_date", "is_new"];
  try {
    const all = await Promise.all(
      ["Y", "N"].map((is_new) =>
        records("index_member_all", { ts_code: query.symbol, is_new }, fields, options),
      ),
    );
    return resolveMembership(query, all.flat());
  } catch (error) {
    if (error instanceof DataError && (error.kind === "rejected" || error.details.code === "partial_table"))
      throw industryRequired();
    throw error;
  }
}

export async function daySeries(
  method: "daily" | "sw_daily" | "index_daily" | "adj_factor",
  symbol: string,
  query: Pick<ComparisonQuery, "from" | "asOf">,
  options: Options,
) {
  const plan = planDataset(method, { symbol, from: query.from, to: query.asOf, asOf: query.asOf });
  const valueField = method === "adj_factor" ? "adj_factor" : "close";
  const fields = ["ts_code", "trade_date", valueField];
  const rows = await records(method, plan.params, fields, options);
  const series = new Map<string, number | null>();
  for (const row of plan.select(rows)) {
    const date = isoDay(row.trade_date);
    const value = row[valueField];
    if (
      !date ||
      series.has(date) ||
      (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value <= 0))
    )
      throw malformed();
    series.set(date, value);
  }
  return series;
}
export async function loadComparisonMarket(
  query: ComparisonQuery,
  options: Options,
): Promise<ComparisonMarket> {
  const industry = await industryFor(query, options);
  const [stock, factors, sector, index] = await Promise.all([
    daySeries("daily", query.symbol, query, options),
    daySeries("adj_factor", query.symbol, query, options),
    daySeries("sw_daily", industry.code, query, options),
    daySeries("index_daily", query.benchmark, query, options),
  ]);
  const days = [...new Set([...stock.keys(), ...factors.keys(), ...sector.keys(), ...index.keys()])].sort();
  return {
    source: "Tushare",
    industry,
    raw: days.map((date) => ({
      date,
      stockClose: stock.get(date) ?? null,
      adjFactor: factors.get(date) ?? null,
      industryClose: sector.get(date) ?? null,
      benchmarkClose: index.get(date) ?? null,
    })),
  };
}

export function syntheticComparison(query: ComparisonQuery): ComparisonMarket {
  const source = "离线合成样本";
  const code = "801120.SI";
  if (
    query.symbol !== SAMPLE.symbol ||
    query.benchmark !== "000300.SH" ||
    (query.industry !== undefined && query.industry !== code)
  ) {
    throw new DataError("no_data", "离线比较样本包含 600519.SH、801120.SI 与 000300.SH。", { source });
  }
  const industry: ComparisonIndustry = {
    code,
    name: "食品饮料",
    selection: query.industry ? "manual" : "historical",
  };
  const sectors = [1000, 1005, 990, 1015, 1020];
  const benchmarks = [2000, 2010, 2005, 2015, 2020];
  const raw = SAMPLE.bars
    .map((bar, i) => ({
      date: bar.date,
      stockClose: bar.close,
      adjFactor: 1,
      industryClose: sectors[i] ?? null,
      benchmarkClose: benchmarks[i] ?? null,
    }))
    .filter((p) => p.date >= query.from && p.date <= query.asOf);
  return { source, industry, raw };
}

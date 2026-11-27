import { addDays, daysBetween, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { planDataset } from "./catalog.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { calculateRotation, type RotationMarket, type RotationQuery } from "./rotation-metrics.js";
import { marketTradingDays } from "./market-calendar.js";
import { instrumentCodes } from "./symbols.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

export {
  ROTATION,
  type RotationQuery,
  type RotationResult,
  rotationObservation,
} from "./rotation-metrics.js";

type Options = TushareOptions & { signal?: AbortSignal | undefined };
type Params = Record<string, string | number>;
function invalid(message: string) {
  return new DataError("invalid", message, { source: "行业轮动" });
}
function malformed(message: string) {
  return new DataError("unavailable", message, { source: "Tushare" });
}
function noData() {
  return new DataError("no_data", "所选区间没有可用的申万一级行业行情。", { source: "行业轮动" });
}
async function records(api: string, params: Params, fields: string[], options: Options) {
  const raw = await requestTushareTable(api, params, fields, options, options.signal);
  const table = readTushareTable(raw, fields);
  if (table.more) throw malformed("供应商返回了截断的行业数据。");
  return table.records;
}
function dateOfCell(value: Cell | undefined) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) throw malformed("交易日期无效。");
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  if (!isCalendarDate(iso)) throw malformed("交易日期无效。");
  return iso;
}
async function industries(options: Options) {
  const rows = await records(
    "index_classify",
    { level: "L1", src: "SW2021" },
    ["index_code", "industry_name", "level"],
    options,
  );
  const sectors = rows.map((row) => {
    const code = row.index_code,
      name = row.industry_name;
    if (
      row.level !== "L1" ||
      typeof code !== "string" ||
      !instrumentCodes.industry.test(code) ||
      typeof name !== "string" ||
      !name.trim()
    )
      throw malformed("行业目录字段无效。");
    return { code, name };
  });
  // The SW2021 classification defines 31 level-one sectors, independent of today's constituents.
  if (sectors.length !== 31 || new Set(sectors.map((s) => s.code)).size !== 31)
    throw malformed("申万2021版一级行业目录不完整。");
  return sectors.sort((a, b) => a.code.localeCompare(b.code));
}
function numeric(v: Cell | undefined, min: number) {
  if (v === null) return null;
  if (typeof v !== "number" || v < min) throw malformed("行业日线数值无效。");
  return v;
}
async function sectorRows(code: string, query: RotationQuery, options: Options) {
  const params = {
    ts_code: code,
    start_date: query.from.replaceAll("-", ""),
    end_date: query.asOf.replaceAll("-", ""),
  };
  return records("sw_daily", params, ["ts_code", "trade_date", "pct_change", "close", "amount"], options);
}
async function readSeries(code: string, query: RotationQuery, options: Options) {
  try {
    return await sectorRows(code, query, options);
  } catch (error) {
    // Some proxies repeatedly reject specific full-year responses but serve both halves.
    const span = daysBetween(query.from, query.asOf);
    if (
      !(error instanceof DataError) ||
      error.kind !== "unavailable" ||
      !["503", "502", "504", "transport_error"].includes(
        String(error.details.code ?? error.details.status),
      ) ||
      span < 1
    )
      throw error;
    const split = addDays(query.from, Math.floor(span / 2));
    const left = await sectorRows(code, { ...query, asOf: split }, options);
    const right = await sectorRows(code, { ...query, from: addDays(split, 1) }, options);
    return [...left, ...right];
  }
}
async function sectorSeries(code: string, query: RotationQuery, options: Options) {
  const rows = await readSeries(code, query, options);
  const data = new Map<string, { pct: number | null; close: number | null; amount: number | null }>();
  for (const row of rows) {
    if (row.ts_code !== code) throw malformed("供应商返回了其他行业的行情。");
    const date = dateOfCell(row.trade_date);
    if (date < query.from || date > query.asOf) continue;
    if (data.has(date)) throw malformed("同一行业同日存在重复行情。");
    data.set(date, {
      pct: numeric(row.pct_change, -100),
      close: numeric(row.close, Number.MIN_VALUE),
      amount: numeric(row.amount, 0),
    });
  }
  return data;
}
async function liveMarket(query: RotationQuery, options: Options): Promise<RotationMarket> {
  const [sectors, dates] = await Promise.all([industries(options), marketTradingDays(query, options)]);
  if (!dates.length) throw noData();
  // Bound parallelism at the gateway, keeping a whole year's daily bars per request.
  const series: Awaited<ReturnType<typeof sectorSeries>>[] = [];
  for (let i = 0; i < sectors.length; i += 4) {
    const group = await Promise.all(sectors.slice(i, i + 4).map((s) => sectorSeries(s.code, query, options)));
    series.push(...group);
  }
  const days = dates.map((date) => {
    const rows = series.map((s) => s.get(date));
    return {
      date,
      pct: rows.map((r) => r?.pct ?? null),
      close: rows.map((r) => r?.close ?? null),
      amount: rows.map((r) => r?.amount ?? null),
    };
  });
  return { sectors, days };
}
function sampleMarket(query: RotationQuery): RotationMarket {
  const sectors = [
    ["801010.SI", "农林牧渔"],
    ["801030.SI", "基础化工"],
    ["801080.SI", "电子"],
    ["801120.SI", "食品饮料"],
    ["801150.SI", "医药生物"],
    ["801710.SI", "建筑材料"],
    ["801780.SI", "银行"],
  ].map(([code, name]) => ({ code: code!, name: name! }));
  const history = [
    "2026-11-09",
    "2026-11-10",
    "2026-11-11",
    "2026-11-12",
    "2026-11-13",
    "2026-11-16",
    "2026-11-17",
    "2026-11-18",
    "2026-11-19",
    "2026-11-20",
  ];
  let previous = sectors.map((_, i) => 1000 + 100 * i);
  const days = history
    .map((date, t) => {
      const pct = sectors.map((_, i) => (((i * 7 + t * 5) % 19) - 9) / 4);
      const close = pct.map((v, i) => Number((previous[i]! * (1 + v / 100)).toFixed(4)));
      previous = close;
      const amount = sectors.map((_, i) => 10000 + 1100 * i + 200 * ((t + i) % 5));
      return { date, pct, close, amount };
    })
    .filter((d) => d.date >= query.from && d.date <= query.asOf);
  return { sectors, days };
}
export async function queryRotation(query: RotationQuery, options: Options = {}) {
  if (query.mode !== "offline" && query.mode !== "tushare") throw invalid("请选择有效数据来源。");
  planDataset("trade_cal", { from: query.from, to: query.asOf, asOf: query.asOf, symbol: "SSE" });
  if (daysBetween(query.from, query.asOf) > 365) throw invalid("行业轮动单次最多覆盖366个自然日。");
  if (query.from < "2021-12-13") throw invalid("申万2021版行业指数的研究区间从2021-12-13开始。");
  const market = query.mode === "offline" ? sampleMarket(query) : await liveMarket(query, options);
  if (!market.days.some((d) => d.pct.some((n) => n !== null))) throw noData();
  return calculateRotation(query, market);
}

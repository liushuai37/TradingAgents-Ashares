import { addDays, daysBetween, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { planDataset } from "./catalog.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { marketTradingDays } from "./market-calendar.js";
import { calculateRotation, type RotationMarket, type RotationQuery } from "./rotation-metrics.js";
import { instrumentCodes } from "./symbols.js";
import { isTransientTushareError, requestTushareTable, type TushareOptions } from "./tushare.js";

export {
  ROTATION,
  type RotationQuery,
  type RotationResult,
  rotationObservation,
} from "./rotation-metrics.js";

type Options = TushareOptions & { signal?: AbortSignal | undefined };
type Params = Record<string, string | number>;
const publicApiCodes = new Set(["401", "403", "429", "502", "503", "504", "2002"]);
const quoteFields = ["ts_code", "trade_date", "pct_change", "close", "amount"];

function failureAdvice(error: DataError) {
  switch (error.kind) {
    case "rejected":
      return "请求被拒绝，请核对服务端凭据和该接口的访问权限。";
    case "rate_limited":
      return "请求受到限流，请稍后再试。";
    case "quota":
      return "调用额度已用尽，请在额度恢复后重试。";
    case "not_configured":
      return "缺少服务端 Tushare 凭据，请先完成配置。";
  }
  if (error.details.code === "timeout") return "连接网关或读取响应超时，请稍后重试并检查网关连通性。";
  if (error.details.code === "transport_error") return "网关连接中断或未能建立，请稍后重试并检查网关连通性。";
  if (error.details.status) return `网关返回 HTTP ${error.details.status}，请检查网关状态后重试。`;
  if (error.details.code && error.details.code !== "malformed_response")
    return "该接口暂时不可用，请稍后重试。";
  return "返回的数据不完整或格式异常，请核对该接口的字段与数据覆盖情况。";
}

export class RotationSourceError extends DataError {
  constructor(
    step: string,
    override readonly cause: DataError,
  ) {
    const code = cause.details.code;
    const diagnostic = code && publicApiCodes.has(code) ? `Tushare 业务码 ${code}，` : "";
    super(cause.kind, `${step}：${diagnostic}${failureAdvice(cause)}`, cause.details);
  }
}

async function rotationInput<T>(step: string, result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    if (error instanceof DataError) throw new RotationSourceError(step, error);
    throw error;
  }
}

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
  return records("sw_daily", params, quoteFields, options);
}
async function readSeries(code: string, query: RotationQuery, options: Options) {
  try {
    return await sectorRows(code, query, options);
  } catch (error) {
    // Some proxies repeatedly reject specific full-year responses but serve both halves.
    const span = daysBetween(query.from, query.asOf);
    if (!isTransientTushareError(error) || span < 1) throw error;
    const split = addDays(query.from, Math.floor(span / 2));
    const left = await sectorRows(code, { ...query, asOf: split }, options);
    const right = await sectorRows(code, { ...query, from: addDays(split, 1) }, options);
    return [...left, ...right];
  }
}
function quote(row: Record<string, Cell>) {
  return {
    pct: numeric(row.pct_change, -100),
    close: numeric(row.close, Number.MIN_VALUE),
    amount: numeric(row.amount, 0),
  };
}
type Quote = ReturnType<typeof quote>;
function marketDay(date: string, quotes: (Quote | undefined)[]) {
  return {
    date,
    pct: quotes.map((q) => q?.pct ?? null),
    close: quotes.map((q) => q?.close ?? null),
    amount: quotes.map((q) => q?.amount ?? null),
  };
}
async function dailyRows(tradeDate: string, options: Options) {
  try {
    return await records("sw_daily", { trade_date: tradeDate }, quoteFields, options);
  } catch (error) {
    if (!isTransientTushareError(error)) throw error;
    return records("sw_daily", { start_date: tradeDate, end_date: tradeDate }, quoteFields, options);
  }
}
async function quotesOnDate(date: string, codes: Set<string>, options: Options) {
  const tradeDate = date.replaceAll("-", "");
  const rows = await dailyRows(tradeDate, options);
  // sw_daily also returns sector subgroups and composite indices, up to 4,000 rows per call.
  if (rows.length >= 4000) throw malformed("申万行业日线达到接口返回上限。");
  const bySector = new Map<string, Quote>();
  for (const row of rows) {
    const code = row.ts_code;
    if (row.trade_date !== tradeDate || typeof code !== "string" || !instrumentCodes.industry.test(code))
      throw malformed("行业日线的日期或指数代码与请求不符。");
    if (!codes.has(code)) continue;
    if (bySector.has(code)) throw malformed("同一行业同日存在重复行情。");
    bySector.set(code, quote(row));
  }
  return marketDay(
    date,
    Array.from(codes, (code) => bySector.get(code)),
  );
}
async function sectorSeries(code: string, query: RotationQuery, options: Options) {
  const rows = await readSeries(code, query, options);
  const data = new Map<string, Quote>();
  for (const row of rows) {
    if (row.ts_code !== code) throw malformed("供应商返回了其他行业的行情。");
    const date = dateOfCell(row.trade_date);
    if (date < query.from || date > query.asOf) continue;
    if (data.has(date)) throw malformed("同一行业同日存在重复行情。");
    data.set(date, quote(row));
  }
  return data;
}
async function readBatches<T, R>(inputs: T[], read: (input: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  for (let i = 0; i < inputs.length; i += 4) {
    result.push(...(await Promise.all(inputs.slice(i, i + 4).map(read))));
  }
  return result;
}
async function liveMarket(query: RotationQuery, options: Options): Promise<RotationMarket> {
  const [sectors, dates] = await Promise.all([
    rotationInput("申万一级行业目录（index_classify）", industries(options)),
    rotationInput("上交所交易日历（trade_cal）", marketTradingDays(query, options)),
  ]);
  if (!dates.length) throw noData();
  if (dates.length < sectors.length) {
    const codes = new Set(sectors.map((sector) => sector.code));
    const days = await readBatches(dates, (date) =>
      rotationInput(`行业日线 ${date}（sw_daily）`, quotesOnDate(date, codes, options)),
    );
    return { sectors, days };
  }
  const series = await readBatches(sectors, ({ code }) =>
    rotationInput(`行业日线 ${code}（sw_daily）`, sectorSeries(code, query, options)),
  );
  const days = dates.map((date) =>
    marketDay(
      date,
      series.map((s) => s.get(date)),
    ),
  );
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

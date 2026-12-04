import { daysBetween, isCalendarDate } from "../../contracts/dates.js";
import { methodSampleBars } from "../../extensions/special-sample.js";
import { DataError } from "../errors.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { calendarExchange } from "./exchanges.js";
import { marketTradingDays } from "./market-calendar.js";
import { SAMPLE } from "./sample.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

type Session = { date: string; upper: number | null; lower: number | null; suspended: boolean | null };
type Options = TushareOptions & { signal?: AbortSignal };
function offlineSessions(symbol: string, from: string, asOf: string): Session[] {
  if (symbol !== SAMPLE.symbol) return [];
  return methodSampleBars.flatMap((bar, i) => {
    if (bar.date < from || bar.date > asOf) return [];
    const prev = methodSampleBars[i - 1]?.close;
    const limit = (mult: number) => (prev == null ? null : Math.round(prev * mult * 100) / 100);
    return [{ date: bar.date, upper: limit(1.1), lower: limit(0.9), suspended: false }];
  });
}
function bad(message: string) {
  return new DataError("unavailable", message, { source: "Tushare" });
}
async function series(
  name: string,
  extra: string[],
  symbol: string,
  from: string,
  asOf: string,
  options: Options,
) {
  const fields = ["ts_code", "trade_date", ...extra];
  const raw = await requestTushareTable(
    name,
    { ts_code: symbol, start_date: from.replaceAll("-", ""), end_date: asOf.replaceAll("-", "") },
    fields,
    options,
    options.signal,
  );
  const batch = readTushareTable(raw, fields);
  if (batch.more) throw bad("成交条件记录不完整。");
  const grouped = new Map<string, Record<string, Cell>[]>();
  for (const row of batch.records) {
    const stamp = row.trade_date;
    if (row.ts_code !== symbol || typeof stamp !== "string" || !/^\d{8}$/.test(stamp))
      throw bad("成交条件标的或日期无效。");
    const date = stamp.slice(0, 4) + "-" + stamp.slice(4, 6) + "-" + stamp.slice(6);
    if (!isCalendarDate(date) || date < from || date > asOf) throw bad("成交条件日期超出窗口。");
    const rows = grouped.get(date) ?? [];
    rows.push(row);
    grouped.set(date, rows);
  }
  return grouped;
}
function numberPrice(v: Cell | undefined) {
  return typeof v === "number" && v > 0 ? v : null;
}
export async function executionCalendar(
  mode: "offline" | "tushare",
  symbol: string,
  from: string,
  asOf: string,
  options: Options = {},
) {
  if (!isCalendarDate(from) || !isCalendarDate(asOf) || from > asOf || daysBetween(from, asOf) > 366)
    throw new DataError("invalid", "成交条件窗口最多 367 个自然日。", { source: "成交情景" });
  const base = { symbol, from, asOf };
  if (mode === "offline") {
    const sessions = offlineSessions(symbol, from, asOf);
    return {
      ...base,
      source: "离线合成日历和交易约束（样本股按昨收 ±10%）",
      complete: sessions.length > 0,
      sessions,
    };
  }
  const exchange = calendarExchange(symbol);
  if (!exchange) return { ...base, source: "该交易所的日历覆盖未知", complete: false, sessions: [] };
  const days = await marketTradingDays({ from, asOf }, options, exchange);
  const [limitReply, suspensionReply] = await Promise.allSettled([
    series("stk_limit", ["up_limit", "down_limit"], symbol, from, asOf, options),
    series("suspend_d", ["suspend_type", "suspend_timing"], symbol, from, asOf, options),
  ]);
  options.signal?.throwIfAborted();
  const limits = limitReply.status === "fulfilled" ? limitReply.value : undefined;
  const suspensions = suspensionReply.status === "fulfilled" ? suspensionReply.value : undefined;
  const sessions = days.map((date) => {
    const rows = limits?.get(date) ?? [],
      susp = suspensions?.get(date) ?? [];
    const row = rows.length === 1 ? rows[0] : undefined;
    const upper = numberPrice(row?.up_limit),
      lower = numberPrice(row?.down_limit);
    const suspended = !suspensions
      ? null
      : susp.length === 0
        ? false
        : susp.some((r) => r.suspend_type === "S")
          ? true
          : null;
    const valid = upper !== null && lower !== null && upper > lower;
    return { date, upper: valid ? upper : null, lower: valid ? lower : null, suspended };
  });
  const missing = [limits ? "" : "stk_limit", suspensions ? "" : "suspend_d"].filter(Boolean);
  return {
    ...base,
    source: "Tushare · trade_cal / stk_limit / suspend_d",
    complete: true,
    sessions,
    ...(missing.length
      ? { temporarilyUnavailable: true, detail: "以下历史交易条件尚未取得：" + missing.join("、") }
      : {}),
  };
}

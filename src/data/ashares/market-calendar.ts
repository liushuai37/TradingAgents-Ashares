import { dayOf, daysBetween, earlierDate, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { TUSHARE_DATASETS } from "./catalog.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

function invalidCalendar() {
  return new DataError("unavailable", "所选交易所日历不完整，或存在无效日期、交易所或开市状态。", {
    source: "Tushare",
  });
}
function calendarDay(cell: Cell | undefined) {
  if (typeof cell !== "string" || !/^\d{8}$/.test(cell)) throw invalidCalendar();
  const date = `${cell.slice(0, 4)}-${cell.slice(4, 6)}-${cell.slice(6)}`;
  if (!isCalendarDate(date)) throw invalidCalendar();
  return date;
}
function openFlag(cell: Cell | undefined) {
  if (cell === 0 || cell === "0") return false;
  if (cell === 1 || cell === "1") return true;
  throw invalidCalendar();
}
/** Market-wide studies use SSE. Stock execution checks request the listing's own calendar. */
export async function marketTradingDays(
  query: { from: string; asOf: string; requiredThrough?: string },
  options: TushareOptions & { signal?: AbortSignal | undefined },
  exchange: "SSE" | "SZSE" | "BSE" = "SSE",
) {
  const params = {
    exchange,
    start_date: query.from.replaceAll("-", ""),
    end_date: query.asOf.replaceAll("-", ""),
  };
  const raw = await requestTushareTable(
    "trade_cal",
    params,
    TUSHARE_DATASETS.trade_cal.fields,
    options,
    options.signal,
  );
  const { records, more } = readTushareTable(raw, ["exchange", "cal_date", "is_open"]);
  if (more) throw invalidCalendar();
  const calendar = new Map<string, boolean>();
  for (const row of records) {
    if (row.exchange !== exchange) throw invalidCalendar();
    const date = calendarDay(row.cal_date);
    if (date < query.from || date > query.asOf) continue;
    if (calendar.has(date)) throw invalidCalendar();
    calendar.set(date, openFlag(row.is_open));
  }
  const dates = [...calendar.keys()].sort();
  const last = dates.at(-1);
  // A watch can request an unpublished future tail. Even then, every calendar day
  // through today and every day up to the last published row must be present.
  if (
    !last ||
    last < (query.requiredThrough ?? query.asOf) ||
    dates.length !== daysBetween(query.from, last) + 1
  )
    throw invalidCalendar();
  return dates.filter((date) => calendar.get(date));
}

export async function watchCalendar(
  query: { from: string; asOf: string },
  options: TushareOptions = {},
  today = dayOf(new Date(Date.now() + 8 * 3_600_000)),
) {
  if (
    !isCalendarDate(query.from) ||
    !isCalendarDate(query.asOf) ||
    query.from > query.asOf ||
    query.from > today
  )
    throw new DataError("invalid", "交易日历的起止日期无效。", { source: "Tushare" });
  const requiredThrough = earlierDate(query.asOf, today) ?? today;
  return { sessions: await marketTradingDays({ ...query, requiredThrough }, options) };
}

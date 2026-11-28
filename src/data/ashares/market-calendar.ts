import { daysBetween, isCalendarDate } from "../../contracts/dates.js";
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
  query: { from: string; asOf: string },
  options: TushareOptions & { signal?: AbortSignal | undefined },
  exchange: "SSE" | "SZSE" = "SSE",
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
  if (calendar.size !== daysBetween(query.from, query.asOf) + 1) throw invalidCalendar();
  return [...calendar.keys()].filter((date) => calendar.get(date)).sort();
}

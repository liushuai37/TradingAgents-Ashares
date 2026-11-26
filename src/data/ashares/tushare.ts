import { isCalendarDate } from "../../contracts/dates.js";
import { ANSWER_BYTES } from "../../contracts/limits.js";
import { bounded } from "../bounded.js";
import type { DailyBar } from "../capabilities.js";
import { DataError } from "../errors.js";

const SOURCE = "Tushare";
const FIELDS = ["ts_code", "trade_date", "open", "high", "low", "close", "vol"] as const;
export type TushareOptions = {
  token?: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
};

function malformed() {
  return new DataError("unavailable", "Tushare returned malformed daily data", { source: SOURCE });
}

/** Read the documented daily table by field name; vol is in lots of 100 shares. */
function readBars(data: unknown, symbol: string, from: string, to: string): DailyBar[] {
  if (!data || typeof data !== "object" || !("fields" in data) || !("items" in data)) throw malformed();
  const { fields, items } = data;
  if (!Array.isArray(fields) || !Array.isArray(items)) throw malformed();
  if (new Set(fields).size !== fields.length || !FIELDS.every((key) => fields.includes(key)))
    throw malformed();
  const indices = Object.fromEntries(FIELDS.map((key) => [key, fields.indexOf(key)])) as Record<
    (typeof FIELDS)[number],
    number
  >;
  const bars: DailyBar[] = [];
  const seen = new Set<string>();
  for (const row of items) {
    if (!Array.isArray(row) || row.length !== fields.length || row[indices.ts_code] !== symbol)
      throw malformed();
    const day: unknown = row[indices.trade_date];
    if (typeof day !== "string" || !/^\d{8}$/.test(day)) throw malformed();
    const date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
    if (!isCalendarDate(date)) throw malformed();
    if (date < from || date > to) continue;
    if (seen.has(date)) throw malformed();
    seen.add(date);
    const value = (key: "open" | "high" | "low" | "close" | "vol") => {
      const cell: unknown = row[indices[key]];
      if (cell === null) return null;
      if (typeof cell !== "number" || !Number.isFinite(cell) || cell < 0) throw malformed();
      return cell;
    };
    const lots = value("vol");
    bars.push({
      date,
      open: value("open"),
      high: value("high"),
      low: value("low"),
      close: value("close"),
      volume: lots === null ? null : Math.round(lots * 100),
      // The daily API does not attest that a bar can never be revised.
      revision: "provisional",
    });
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date));
}

export async function tushareDaily(
  options: TushareOptions & { token: string },
  symbol: string,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<DailyBar[]> {
  const { token } = options;
  const url = options.baseUrl ?? process.env.TUSHARE_BASE_URL ?? "https://api.tushare.pro";
  const deadline = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_name: "daily",
        token,
        fields: FIELDS.join(","),
        params: { ts_code: symbol, start_date: from.replaceAll("-", ""), end_date: to.replaceAll("-", "") },
      }),
      signal: requestSignal,
    });
    if (!response.ok) {
      const kind =
        response.status === 429
          ? "rate_limited"
          : response.status === 401 || response.status === 403
            ? "rejected"
            : "unavailable";
      throw new DataError(kind, `Tushare HTTP ${response.status}`, {
        source: SOURCE,
        status: response.status,
      });
    }
    const reply: unknown = await bounded(response, ANSWER_BYTES, malformed).json();
    if (!reply || typeof reply !== "object" || !("code" in reply) || typeof reply.code !== "number")
      throw malformed();
    if (reply.code !== 0) {
      // Messages from compatible gateways can echo the submitted token.
      throw new DataError(
        reply.code === 2002 ? "rejected" : "unavailable",
        `Tushare API code ${reply.code}`,
        {
          source: SOURCE,
          code: String(reply.code),
        },
      );
    }
    if (!("data" in reply)) throw malformed();
    return readBars(reply.data, symbol, from, to);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DataError) throw error;
    throw new DataError("unavailable", "Could not read the Tushare daily endpoint", { source: SOURCE });
  }
}

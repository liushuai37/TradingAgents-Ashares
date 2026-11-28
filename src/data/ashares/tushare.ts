import { setTimeout as delay } from "node:timers/promises";
import { isCalendarDate } from "../../contracts/dates.js";
import { ANSWER_BYTES } from "../../contracts/limits.js";
import { bounded } from "../bounded.js";
import type { DailyBar } from "../capabilities.js";
import { DataError, type DataErrorKind } from "../errors.js";

const SOURCE = "Tushare";
const FIELDS = ["ts_code", "trade_date", "open", "high", "low", "close", "vol"] as const;
export type TushareOptions = {
  token?: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
};

function malformed() {
  return new DataError("unavailable", "Tushare returned malformed table data", {
    source: SOURCE,
    code: "malformed_response",
  });
}

function failureKind(code: number, message?: unknown): DataErrorKind {
  if (code === 401 || code === 403 || code === 2002) return "rejected";
  if (code === 429) return "rate_limited";
  if (typeof message === "string") {
    if (/每分钟|频率|频次|频繁|rate limit/i.test(message)) return "rate_limited";
    if (/权限|无权|积分不足|无效.*token|invalid token|permission denied/i.test(message)) return "rejected";
  }
  return "unavailable";
}

export function isTransientTushareError(error: unknown): error is DataError {
  if (!(error instanceof DataError) || error.kind !== "unavailable") return false;
  return ["timeout", "transport_error", "502", "503", "504"].includes(
    String(error.details.status ?? error.details.code),
  );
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

/** The SDK sends the method in the body; its configured URL is the complete POST destination. */
export async function requestTushareTable(
  apiName: string,
  params: Record<string, string | number>,
  fields: readonly string[],
  options: TushareOptions,
  signal?: AbortSignal,
): Promise<unknown> {
  const token = (options.token ?? process.env.TUSHARE_TOKEN)?.trim();
  if (!token)
    throw new DataError("not_configured", "Configure TUSHARE_TOKEN on the server", { source: SOURCE });
  const url = options.baseUrl ?? process.env.TUSHARE_BASE_URL ?? "https://api.tushare.pro";
  async function readOnce(requestSignal: AbortSignal) {
    const response = await (options.fetch ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_name: apiName, token, fields: fields.join(","), params }),
      signal: requestSignal,
    });
    if (!response.ok) {
      throw new DataError(failureKind(response.status), `Tushare HTTP ${response.status}`, {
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
        failureKind(reply.code, "msg" in reply ? reply.msg : undefined),
        `Tushare API code ${reply.code}`,
        {
          source: SOURCE,
          code: String(reply.code),
        },
      );
    }
    if (!("data" in reply)) throw malformed();
    return reply.data;
  }
  async function attempt() {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(30_000);
    try {
      return await readOnce(signal ? AbortSignal.any([signal, deadline]) : deadline);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DataError) throw error;
      if (error instanceof SyntaxError) throw malformed();
      const timedOut = deadline.aborted || (error instanceof Error && error.name === "TimeoutError");
      throw new DataError(
        "unavailable",
        timedOut ? "Tushare request timed out" : "Could not read the Tushare endpoint",
        {
          source: SOURCE,
          code: timedOut ? "timeout" : "transport_error",
        },
      );
    }
  }
  try {
    return await attempt();
  } catch (error) {
    if (!isTransientTushareError(error)) throw error;
    try {
      await delay(300, undefined, { signal });
    } finally {
      signal?.throwIfAborted();
    }
    return attempt();
  }
}

export async function tushareDaily(
  options: TushareOptions & { token: string },
  symbol: string,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<DailyBar[]> {
  const end = to.replaceAll("-", "");
  const dates: Record<string, string> =
    from === to ? { trade_date: end } : { start_date: from.replaceAll("-", ""), end_date: end };
  const table = await requestTushareTable("daily", { ts_code: symbol, ...dates }, FIELDS, options, signal);
  return readBars(table, symbol, from, to);
}

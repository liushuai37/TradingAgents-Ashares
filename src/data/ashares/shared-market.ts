import { z } from "zod";
import { isCalendarDate } from "../../contracts/dates.js";
import { ANSWER_BYTES } from "../../contracts/limits.js";
import { bounded } from "../bounded.js";
import type { DailyBar, DailyBars } from "../capabilities.js";
import { DataError } from "../errors.js";

export const SHARED_SOURCE = "Shared A-share market service";
const decimal = z
  .string()
  .regex(/^[0-9]+(?:\.[0-9]+)?$/)
  .transform(Number)
  .refine(Number.isFinite);
const dailyPage = z.object({
  dataVersion: z.string().min(1),
  rows: z
    .array(
      z.object({
        symbol: z.string(),
        tradeDate: z.string().refine(isCalendarDate),
        bar: z
          .object({
            open: decimal,
            high: decimal,
            low: decimal,
            close: decimal,
            volumeShares: decimal.nullable(),
          })
          .nullable(),
        adjFactor: decimal.nullable(),
      }),
    )
    .max(1000),
  coverage: z.object({
    status: z.enum(["complete", "partial", "unpublished"]),
    pendingStockDays: z.number().int().nonnegative(),
    unpublishedOpenStockDays: z.number().int().nonnegative().optional(),
    unknownCalendarStockDays: z.number().int().nonnegative().optional(),
  }),
  nextCursor: z.string().min(1).nullable(),
});

export async function sharedDaily(
  base: string,
  symbol: string,
  from: string,
  to: string,
  version: { value?: string },
  includeFactors: boolean,
  signal?: AbortSignal,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) {
  const endpoint = new URL(base);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.username ||
    endpoint.password
  )
    throw new DataError("invalid", "Invalid MARKET_DATA_URL", { source: SHARED_SOURCE });
  endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/v1/market/daily-bars";
  endpoint.search = new URLSearchParams({ symbols: symbol, from, to, pageSize: "1000" }).toString();
  const token = process.env.MARKET_READ_TOKEN;
  const malformed = () =>
    new DataError("unavailable", "Invalid market service page", { source: SHARED_SOURCE });
  const bars: DailyBar[] = [];
  const seen = new Set<string>();
  let lastDate = "";
  let coverage: DailyBars["coverage"];
  while (true) {
    if (version.value) endpoint.searchParams.set("dataVersion", version.value);
    const timeout = AbortSignal.timeout(45_000);
    const response = await fetcher(endpoint, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => {
      signal?.throwIfAborted();
      throw new DataError("unavailable", "Could not reach market service", { source: SHARED_SOURCE });
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DataError(
        response.status === 401 || response.status === 403 ? "rejected" : "unavailable",
        `Market service HTTP ${response.status}`,
        { source: SHARED_SOURCE, status: response.status },
      );
    }
    const parsed = dailyPage.safeParse(
      await bounded(response, ANSWER_BYTES, malformed)
        .json()
        .catch(() => {
          throw malformed();
        }),
    );
    if (!parsed.success) throw malformed();
    const page = parsed.data;
    if (version.value && page.dataVersion !== version.value) throw malformed();
    version.value = page.dataVersion;
    for (const row of page.rows) {
      if (row.symbol !== symbol || row.tradeDate <= lastDate || row.tradeDate < from || row.tradeDate > to)
        throw malformed();
      lastDate = row.tradeDate;
      if (row.bar)
        bars.push({
          date: row.tradeDate,
          open: row.bar.open,
          high: row.bar.high,
          low: row.bar.low,
          close: row.bar.close,
          volume: row.bar.volumeShares,
          revision: "provisional",
          ...(includeFactors ? { adj_factor: row.adjFactor } : {}),
        });
    }
    coverage = {
      from: bars[0]?.date ?? null,
      through: bars.at(-1)?.date ?? null,
      complete: page.coverage.status === "complete",
      missing_sessions: page.coverage.pendingStockDays + (page.coverage.unpublishedOpenStockDays ?? 0),
      ...(page.coverage.unknownCalendarStockDays ? { complete_reason: "unknown_trading_calendar" } : {}),
    };
    if (page.nextCursor === null) return { bars, coverage };
    if (seen.has(page.nextCursor)) throw malformed();
    seen.add(page.nextCursor);
    endpoint.searchParams.set("cursor", page.nextCursor);
  }
}

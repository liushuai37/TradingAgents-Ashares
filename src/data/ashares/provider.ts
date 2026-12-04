import { addDays, isCalendarDate } from "../../contracts/dates.js";
import type { Call, DailyBar, DailyBars, DataProvider, Quote, QuoteBatch } from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";
import type { Providers } from "../router.js";
import { daySeries } from "./comparison-data.js";
import { SAMPLE } from "./sample.js";
import { instrumentCodes } from "./symbols.js";
import { type TushareOptions, tushareDaily } from "./tushare.js";

const VENUES = { SH: "XSHG", SZ: "XSHE", BJ: "BJSE" };
type Window = { from: string; to: string };

/** A run has one source. An empty, failed or unsupported request stays with that source. */
export function aShareProviders(
  mode: "offline" | "tushare",
  asOf: string,
  options: TushareOptions & { offlineBars?: readonly DailyBar[] } = {},
): Providers {
  const offlineBars = options.offlineBars ?? SAMPLE.bars;
  const source = mode === "offline" ? "Offline synthetic A-share sample" : "Tushare";
  if (!isCalendarDate(asOf)) throw new DataError("invalid", "Invalid research date", { source });
  const token = (options.token ?? process.env.TUSHARE_TOKEN)?.trim();
  if (mode === "tushare" && !token)
    throw new DataError("not_configured", "Configure TUSHARE_TOKEN on the server", { source });
  async function daily(key: string, window: Window, call?: Call): Promise<DailyBars> {
    call?.signal?.throwIfAborted();
    const { kind, id } = parseInstrument(key);
    const mic = /^(XSHG|XSHE|BJSE):(T?\d{6})$/.exec(id);
    const symbol = mic
      ? `${mic[2]}.${Object.entries(VENUES).find(([, venue]) => venue === mic[1])?.[0]}`
      : id;
    if (kind !== "security" || !instrumentCodes.stock.test(symbol)) {
      throw new DataError("unsupported", `Expected an A-share listing such as 600519.SH, got ${key}`, {
        source,
      });
    }
    const { from } = window;
    if (!isCalendarDate(from) || !isCalendarDate(window.to) || window.to < from) {
      throw new DataError("invalid", "Invalid daily price window", { source });
    }
    const to = window.to < asOf ? window.to : asOf;
    let bars: DailyBar[];
    if (to < from)
      throw new DataError("no_data", "Requested window starts after the research date", { source });
    if (mode === "offline") {
      if (symbol !== SAMPLE.symbol)
        throw new DataError("no_data", `The offline sample covers ${SAMPLE.symbol} only`, { source });
      bars = offlineBars.filter((bar) => bar.date >= from && bar.date <= to);
    } else {
      bars = await tushareDaily({ ...options, token: token ?? "" }, symbol, from, to, call?.signal);
    }
    const first = bars[0];
    const last = bars.at(-1);
    if (!first || !last)
      throw new DataError("no_data", `No daily bars for ${symbol} from ${from} to ${to}`, { source });
    if (call?.includeAdjustmentFactors) {
      if (mode === "offline") bars = bars.map((bar) => ({ ...bar, adj_factor: 1 }));
      else {
        // Factor access is optional. A provider permission or rate limit must not discard valid raw bars.
        const fetchOptions = call.signal ? { ...options, signal: call.signal } : options;
        const factors = await daySeries("adj_factor", symbol, { from, asOf: to }, fetchOptions).catch(
          (error) => {
            if (!(error instanceof DataError)) throw error;
            return new Map<string, number | null>();
          },
        );
        bars = bars.map((bar) => ({ ...bar, adj_factor: factors.get(bar.date) ?? null }));
      }
    }
    return {
      instrument: {
        key: symbol,
        venue: VENUES[symbol.slice(-2) as keyof typeof VENUES],
        currency: "CNY",
        classification: { instrument_type: "stock" },
      },
      price_basis: "unadjusted",
      bars,
      // daily does not report suspension dates or account for every exchange session.
      coverage: { from: first.date, through: last.date, complete: null, missing_sessions: 0 },
      earlier_end:
        mode === "offline" && offlineBars.some((bar) => bar.date < from) ? addDays(from, -1) : null,
    };
  }
  async function quote(key: string, call?: Call): Promise<Quote> {
    const { bars, instrument } = await daily(key, { from: addDays(asOf, -365), to: asOf }, call);
    const bar = bars.at(-1);
    if (!bar) throw new DataError("no_data", `No closing quote for ${key}`, { source });
    return {
      instrument: instrument ?? null,
      price_basis: "unadjusted",
      quote_kind: "last_close",
      session_date: bar.date,
      price: bar.close ?? null,
      day: {
        open: bar.open ?? null,
        high: bar.high ?? null,
        low: bar.low ?? null,
        volume: bar.volume ?? null,
      },
    };
  }
  const provider: DataProvider = {
    name: source,
    capabilities: {
      priceHistory: {
        daily,
        dailyPair: ([a, b], window, call) => Promise.all([daily(a, window, call), daily(b, window, call)]),
      },
      quotes: {
        quote,
        many: async (keys, call) => {
          const result: QuoteBatch = { quotes: [], errors: [] };
          for (const instrument of keys) {
            try {
              result.quotes.push({ instrument, quote: await quote(instrument, call) });
            } catch (error) {
              if (!(error instanceof DataError)) throw error;
              result.errors.push({ instrument, message: error.message, kind: error.kind });
            }
          }
          return result;
        },
      },
    },
  };
  return { ashares: provider };
}

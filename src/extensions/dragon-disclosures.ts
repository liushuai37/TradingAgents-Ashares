import { z } from "zod";
import { addDays } from "../contracts/dates.js";
import { type Cell, readTushareTable } from "../data/ashares/datasets.js";
import { marketTradingDays } from "../data/ashares/market-calendar.js";
import { requestTushareTable, type TushareOptions } from "../data/ashares/tushare.js";
import { DataError } from "../data/errors.js";
import { defineTool } from "../tools/tool.js";
import type { ResearchInput } from "../web/research.js";
import { exampleDisclosure, methodSampleBars } from "./special-sample.js";

const tables = {
  top_list: [
    "trade_date",
    "ts_code",
    "reason",
    "close",
    "pct_change",
    "turnover_rate",
    "l_buy",
    "l_sell",
    "net_amount",
    "amount",
  ],
  top_inst: ["trade_date", "ts_code", "exalter", "side", "reason", "buy", "sell", "net_buy"],
} as const;
type RawRow = Record<string, Cell>;
const row = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export const DRAGON_DISCLOSURES = z.object({
  symbol: z.string(),
  asOf: z.string(),
  source: z.string(),
  tradingDays: z.array(z.string()),
  disclosures: z.array(row),
  seats: z.array(row),
  missingSeatDays: z.array(z.string()),
  unverifiedDays: z.array(z.string()).optional(),
  notes: z.array(z.string()),
  exchange: z.enum(["SSE", "SZSE", "BSE"]).optional(),
});
async function table(
  api: keyof typeof tables,
  symbol: string,
  day: string,
  options: TushareOptions,
  signal: AbortSignal,
) {
  const stamp = day.replaceAll("-", "");
  const raw = await requestTushareTable(
    api,
    { ts_code: symbol, trade_date: stamp },
    tables[api],
    options,
    signal,
  );
  const { records, more } = readTushareTable(raw, tables[api]);
  if (more || records.length >= 10000)
    throw new DataError("unavailable", "龙虎榜接口返回的单日结果不完整。", { source: "Tushare" });
  const rows = records.filter((r) => r.ts_code === symbol && r.trade_date === stamp);
  return { rows, verified: rows.length === records.length };
}
async function queryDisclosure(symbol: string, day: string, options: TushareOptions, signal: AbortSignal) {
  const listing = await table("top_list", symbol, day, options, signal);
  const disclosures = listing.rows;
  if (!disclosures.length) return { disclosures, seats: [], verified: listing.verified };
  // The daily list is usable if this account cannot read the separately permissioned seat table.
  try {
    const seats = await table("top_inst", symbol, day, options, signal);
    return { disclosures, seats: seats.rows, verified: listing.verified && seats.verified };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof DataError) || error.kind !== "rejected") throw error;
    return { disclosures, seats: null, verified: listing.verified };
  }
}
export function disclosureTool({ symbol, date, mode }: ResearchInput, options: TushareOptions = {}) {
  return defineTool({
    name: "dragon_disclosures",
    description: "取得研究日收盘后可见的最近十个开市日龙虎榜明细与披露席位。",
    kind: "data",
    parallelSafe: true,
    input: z.object({}),
    output: DRAGON_DISCLOSURES,
    async run(_, { signal }) {
      const offline = mode === "offline";
      const exchange = symbol.endsWith(".SZ") ? "SZSE" : symbol.endsWith(".BJ") ? "BSE" : "SSE";
      const recentDays = offline
        ? methodSampleBars.map((b) => b.date).filter((d) => d <= date)
        : await marketTradingDays({ from: addDays(date, -31), asOf: date }, { ...options, signal }, exchange);
      const tradingDays = recentDays.slice(-10);
      const source = offline ? "离线合成龙虎榜样本" : "Tushare";
      const disclosures: RawRow[] = [],
        seats: RawRow[] = [],
        missingSeatDays: string[] = [],
        unverifiedDays: string[] = [];
      for (const day of tradingDays) {
        signal.throwIfAborted();
        const lists = offline
          ? { ...exampleDisclosure(symbol, day), verified: true }
          : await queryDisclosure(symbol, day, options, signal);
        if (!lists.verified) unverifiedDays.push(day);
        disclosures.push(...lists.disclosures);
        if (lists.seats === null) missingSeatDays.push(day);
        else seats.push(...lists.seats);
      }
      const notes = [
        offline ? "使用离线样本日历逐日核对上榜原因。" : `使用 ${exchange} 交易日历逐日核对上榜原因。研究截止日按收盘后处理。`,
        ...(missingSeatDays.length ? ["部分日期无席位接口访问权限，席位集中度未知。"] : []),
        ...(unverifiedDays.length ? ["部分日期的来源混入其他股票或日期。已筛选匹配行，这些日期的披露完整性未知。"] : []),
      ];
      const payload: z.infer<typeof DRAGON_DISCLOSURES> = {
        source, symbol, asOf: date, tradingDays, disclosures, seats, missingSeatDays, unverifiedDays, notes, exchange,
      };
      return {
        payload,
        summary: `${tradingDays.length} 个样本交易日，${disclosures.length} 条上榜原因、${seats.length} 条披露席位。`,
        provenance: { subject: symbol, source, as_of: date },
      };
    },
  });
}

import type { EventEnvelope } from "../contracts/index.js";
import type { EvidenceStore } from "../tools/evidence-store.js";
import { BARS } from "../tools/price-history.js";

export type PriceSeries = {
  evidence: string;
  symbol: string;
  source: string;
  asOf: string | null;
  priceBasis: string | null;
  currency: string | null;
  bars: {
    date: string;
    open: number | null;
    high: number | null;
    low: number | null;
    close: number | null;
    volume: number | null;
  }[];
};

/** Project the exact retained payload when its originating call completes. */
export function priceSeries({ event, run }: EventEnvelope, store: EvidenceStore): PriceSeries | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (record?.tool !== "price_history" || record.call !== event.call || record.run !== run) return;
  const result = BARS.safeParse(record.payload);
  if (!result.success) return;
  const data = result.data;
  return {
    evidence: record.id,
    symbol: data.symbol,
    source: record.provenance.source,
    asOf: data.through,
    priceBasis: data.price_basis,
    currency: data.currency,
    bars: data.dates.map((date, i) => ({
      date,
      open: data.opens[i] ?? null,
      high: data.highs[i] ?? null,
      low: data.lows[i] ?? null,
      close: data.closes[i] ?? null,
      volume: data.volumes[i] ?? null,
    })),
  };
}

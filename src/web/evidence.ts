import type { EventEnvelope } from "../contracts/index.js";
import type { ComparisonResult } from "../data/ashares/comparison.js";
import { COMPARISON } from "../data/ashares/comparison-contract.js";
import type { DatasetResult } from "../data/ashares/datasets.js";
import { MARKET, type MarketStudy } from "../data/ashares/market.js";
import type { EvidenceStore } from "../tools/evidence-store.js";
import { BARS } from "../tools/price-history.js";
import { TUSHARE_TABLE } from "../tools/tushare-dataset.js";

export type DatasetSnapshot = DatasetResult & { evidence: string };
export type ComparisonSnapshot = { evidence: string; comparison: ComparisonResult };
export type MarketSnapshot = { evidence: string; market: MarketStudy };
export type ExtensionSnapshot = {
  evidence: string;
  tool: string;
  source: string;
  summary: string;
  asOf?: string;
  subject?: string;
  inputs: string[];
  payload: unknown;
};

/** Keep only results published by the selected workflow's registered evidence tools. */
export function extensionSnapshot(
  { event, run }: EventEnvelope,
  store: EvidenceStore,
  retainedNames: readonly string[],
): ExtensionSnapshot | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (
    !record ||
    record.run !== run ||
    record.call !== event.call ||
    record.payload === undefined ||
    !retainedNames.includes(record.tool)
  )
    return;
  const { source, as_of, subject } = record.provenance;
  return {
    evidence: record.id,
    tool: record.tool,
    summary: event.summary,
    source,
    inputs: record.inputs,
    ...(as_of ? { asOf: as_of } : {}),
    ...(subject ? { subject } : {}),
    payload: record.payload,
  };
}

export function marketSnapshot(
  { event, run }: EventEnvelope,
  store: EvidenceStore,
): MarketSnapshot | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (record?.tool !== "ashare_market" || record.call !== event.call || record.run !== run) return;
  return { evidence: record.id, market: MARKET.parse(record.payload) };
}

export function comparisonSnapshot(
  { event, run }: EventEnvelope,
  store: EvidenceStore,
): ComparisonSnapshot | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (record?.tool !== "ashare_comparison" || record.call !== event.call || record.run !== run) return;
  return { evidence: record.id, comparison: COMPARISON.parse(record.payload) };
}

export function datasetSnapshot(
  { event, run }: EventEnvelope,
  store: EvidenceStore,
): DatasetSnapshot | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (record?.tool !== "tushare_dataset" || record.call !== event.call || record.run !== run) return;
  const result = TUSHARE_TABLE.safeParse(record.payload);
  if (!result.success) return;
  const { symbol, ...payload } = result.data;
  return { ...payload, ...(symbol ? { symbol } : {}), evidence: record.id };
}

export type PriceSeries = {
  capturedAt?: string;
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
    adjFactor?: number | null;
  }[];
};

/** Project the exact retained payload when its originating call completes. */
export function priceSeries({ event, run }: EventEnvelope, store: EvidenceStore): PriceSeries | undefined {
  if (event.type !== "tool.completed" || !event.evidence) return;
  const record = store.get(event.evidence);
  if (record?.tool !== "price_history" || record.call !== event.call || record.run !== run) return;
  return frozenPriceSeries(record);
}

export function frozenPriceSeries(
  record: NonNullable<ReturnType<EvidenceStore["get"]>>,
): PriceSeries | undefined {
  const result = BARS.safeParse(record.payload);
  if (!result.success) return;
  const data = result.data;
  return {
    evidence: record.id,
    ...(record.provenance.captured_at ? { capturedAt: record.provenance.captured_at } : {}),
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
      ...(data.adj_factors ? { adjFactor: data.adj_factors[i] ?? null } : {}),
    })),
  };
}

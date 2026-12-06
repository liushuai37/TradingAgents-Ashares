import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeChan, METHOD_RESULT } from "../src/methods/index.js";
import type { PriceSeries } from "../src/web/evidence.js";

const series: PriceSeries = {
  symbol: "600519.SH",
  priceBasis: "unadjusted",
  currency: "CNY",
  source: "Library S01",
  evidence: "e1",
  asOf: "2026-01-09",
  bars: [
    [8, 11],
    [10, 15],
    [11, 13],
    [9, 12],
    [7, 10],
    [8, 11],
  ].map(([low, high], i) => ({
    date: "2026-01-" + String(4 + i).padStart(2, "0"),
    low: low!,
    high: high!,
    open: low!,
    close: high!,
    volume: 1,
  })),
};
const signal = new AbortController().signal;

test("Library S01 projections share the frozen series, timestamps and evidence contract", async () => {
  const full = await analyzeChan(series, series.asOf!, signal);
  assert.equal(full.details.rule_version, "chan-l0-strict/1+chan-centers-v2+chan-stroke-centers/1");
  assert.deepEqual(full.overlays, [
    {
      id: "fractal:2026-01-05",
      kind: "point",
      label: "顶分型",
      points: [{ date: "2026-01-05", price: 15 }],
      confirmedAt: "2026-01-08",
      evidenceIds: ["e1"],
    },
  ]);
  const before = await analyzeChan(series, "2026-01-07", signal);
  assert.deepEqual(before.overlays, []);
  assert.equal(before.details.data_version, full.details.data_version);
  const intraday = await analyzeChan(
    { ...series, capturedAt: "2026-01-08T12:00:00+08:00" },
    series.asOf!,
    signal,
  );
  assert.deepEqual(intraday.overlays, []);
  assert.notEqual(intraday.details.data_version, full.details.data_version);
  assert.equal(METHOD_RESULT.safeParse({ ...full, asOf: "2026-01-07" }).success, false);
  assert.equal(METHOD_RESULT.safeParse({ ...full, evidenceIds: ["other"] }).success, false);
  assert.equal(METHOD_RESULT.safeParse({ ...full, version: "1.0.0", details: {} }).success, true);
});

test("incomplete OHLC fails with the source row instead of manufacturing a Chan structure", async () => {
  const broken = { ...series, bars: [{ ...series.bars[0]!, close: null }] };
  await assert.rejects(analyzeChan(broken, series.asOf!, signal), /e1\/2026-01-04.*OHLC/);
});

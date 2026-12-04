import { expect, test } from "bun:test";
import { indicatorReading } from "../src/chart-layers";

test("indicator detail reports native last values, zero and warmup", () => {
  expect(indicatorReading({ name: "MA", calcParams: [5], result: [{}, { ma1: 102.6 }] })).toBe(
    "MA · MA5 102.60",
  );
  expect(indicatorReading({ name: "MACD", calcParams: [], result: [{ dif: 0, dea: undefined }] })).toBe(
    "MACD · DIF 0.00",
  );
  expect(indicatorReading({ name: "RSI", calcParams: [], result: [{}] })).toBe("RSI · 样本不足");
});

import { aShareProviders } from "../../src/data/ashares/provider";
import { route } from "../../src/data/router";
import { adjustBars, availableBases } from "../src/chart-adjustment";

const bar = { date: "2026-11-16", open: 10, high: 12, low: 9, close: 11, volume: 23, adjFactor: 2 };
const bars = [
  bar,
  { ...bar, date: "2026-11-17", adjFactor: null },
  { ...bar, date: "2026-11-18", adjFactor: 4 },
];
test("OHLC adjusts before aggregation, preserving gaps and actual volume", () => {
  expect(availableBases(bars, "unadjusted")).toEqual(["raw", "qfq", "hfq"]);
  expect(adjustBars(bars, "qfq")).toEqual([
    { ...bar, open: 5, high: 6, low: 4.5, close: 5.5 },
    { ...bars[1], open: null, high: null, low: null, close: null },
    bars[2],
  ]);
  expect(adjustBars(bars, "hfq")[0]?.close).toBe(22);
  expect(adjustBars(bars, "raw")).toBe(bars);
  expect(availableBases(bars.slice(0, 2), "unadjusted")).toEqual(["raw", "hfq"]);
  expect(availableBases(bars, null)).toEqual(["raw"]);
  expect(availableBases([{ ...bar, adjFactor: undefined }], "unadjusted")).toEqual(["raw"]);
});

test("invalid factors cannot supply an adjustment basis, even at a zero denominator", () => {
  for (const adjFactor of [0, -1, Infinity, NaN]) {
    expect(availableBases([{ ...bar, adjFactor }], "unadjusted")).toEqual(["raw"]);
  }
  expect(adjustBars([], "qfq")).toEqual([]);
  expect(availableBases([{ ...bar, adjFactor: 0.5 }], "unadjusted")).toEqual(["raw", "qfq", "hfq"]);
});

test("research daily bars join adjustment factors by session and respect the cutoff", async () => {
  const date = "2026-11-18",
    stock = "600519.SH";
  const used: string[] = [];
  const { priceHistory } = route(
    aShareProviders("tushare", date, {
      token: "sample",
      fetch: async (_url, init) => {
        const req = JSON.parse(String(init?.body));
        used.push(req.api_name);
        expect(req.params.end_date).toBe("20261118");
        const items =
          req.api_name === "daily"
            ? [
                [stock, "20261116", 10, 12, 9, 11, 3],
                [stock, "20261118", 10, 11, 9, 10, 2],
              ]
            : [
                [stock, "20261118", 4],
                [stock, "20261120", 9],
              ];
        return Response.json({ code: 0, data: { fields: req.fields.split(","), items } });
      },
    }),
  ).capabilities;
  const answer = await priceHistory.daily(
    stock,
    { from: "2026-11-16", to: "2026-11-20" },
    { includeAdjustmentFactors: true },
  );
  expect(answer.data.bars.map((b) => b.adj_factor)).toEqual([null, 4]);
  expect(used.sort()).toEqual(["adj_factor", "daily"]);
});

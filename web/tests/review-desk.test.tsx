import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PortfolioResult } from "../src/PortfolioPage";
import { EvaluationResult, ReplaySnapshot } from "../src/ReplayPage";
import type { Replay, Trade } from "../src/review-data";
import { plottedTrades } from "../src/TradeChart";
import { workspacePage } from "../src/task-data";

test("manual fill markers require the same stock, raw currency and a candle available by valuation date", () => {
  const bar = { open: 10, close: 11, high: 12, low: 9, volume: 10, date: "2026-11-20" };
  const s = {
    evidence: "e1",
    source: "fixture",
    asOf: bar.date,
    priceBasis: "unadjusted",
    currency: "CNY",
    symbol: "600519.SH",
    bars: [bar, { ...bar, date: "2026-11-23" }],
  };
  const f = { id: "a", symbol: s.symbol, date: bar.date } as Trade;
  const fills = [
    f,
    { ...f, date: "2026-11-19" },
    { ...f, date: "2026-11-23" },
    { ...f, symbol: "000001.SZ" },
  ];
  assert.deepEqual(plottedTrades(s, fills, bar.date), [f]);
  assert.deepEqual(plottedTrades({ ...s, priceBasis: "qfq" }, fills, bar.date), []);
  assert.deepEqual(plottedTrades({ ...s, currency: null }, fills, bar.date), []);
});
test("empty desks can open both historical tools", () => {
  for (const view of ["replay", "portfolio"]) assert.equal(workspacePage(view, true), view);
});
test("replays keep raw candles in their own chart and limit Chan overlays to the analysis chart", () => {
  const asOf = "2026-11-20",
    symbol = "600519.SH";
  const data: Replay = {
    taskId: "replay",
    workflowId: "chan-theory",
    version: "2.0.0",
    symbol,
    asOf,
    mode: "offline",
    startDate: asOf,
    endDate: asOf,
    signals: [],
    observations: [],
    reportAvailable: false,
    priceSeries: [
      {
        symbol,
        asOf,
        evidence: "e1",
        source: "sample",
        currency: "CNY",
        priceBasis: "unadjusted",
        bars: [{ date: asOf, open: 10, high: 12, low: 9, close: 11, volume: 100 }],
      },
    ],
    overlays: [
      {
        id: "one",
        kind: "point",
        label: "观察",
        confirmedAt: asOf,
        evidenceIds: ["e1"],
        points: [{ date: asOf, price: 11 }],
      },
    ],
  };
  for (const workflowId of ["chan-theory", "dragon-tiger"]) {
    const html = renderToStaticMarkup(<ReplaySnapshot data={{ ...data, workflowId }} />);
    const raw = html.match(/<section aria-label="原始 K 线图">([\s\S]*?)<\/section>/)?.[1];
    assert.ok(raw);
    assert.match(raw, /role="img"/);
    assert.equal(raw.includes("显示截至回放日确认的图层"), workflowId !== "chan-theory");
    assert.ok(!raw.includes("缠论"));
    assert.match(html, /aria-label="缠论分析图"/);
    assert.match(html, /起点与范围对照/);
  }
});
test("an unlinked manual fill keeps the judgment without inventing a research reference", () => {
  const trade: Trade = {
    id: "free",
    symbol: "000001.SZ",
    mode: "offline",
    date: "2026-11-19",
    time: "10:00",
    side: "buy",
    quantity: 100,
    price: 12,
    fees: 2,
    judgment: "纸上演练",
    taskId: null,
    evidence: null,
    researchDate: null,
    researchTiming: "unlinked",
    researchAvailableAt: null,
  };
  const html = renderToStaticMarkup(
    <PortfolioResult
      snapshot={{
        mode: "offline",
        asOf: trade.date,
        snapshotId: "u",
        trades: [trade],
        positions: [],
        totals: {
          cost: 1202,
          realized: 0,
          fees: 2,
          netCashFlow: -1202,
          value: null,
          unrealized: null,
          pnl: null,
        },
        notes: [],
      }}
    />,
  );
  assert.match(html, /未关联研究/);
  assert.match(html, /独立录入/);
  assert.match(html, /纸上演练/);
  assert.ok(!html.includes("view=report"));
});
test("an unpriced holding does not become zero net asset value", () => {
  const html = renderToStaticMarkup(
    <PortfolioResult
      snapshot={{
        mode: "offline",
        asOf: "2026-11-20",
        snapshotId: "a",
        trades: [],
        positions: [],
        totals: { cost: 0, realized: 0, fees: 0, netCashFlow: 0, value: null, unrealized: null, pnl: null },
        notes: [],
      }}
    />,
  );
  assert.match(html, /无法估值/);
  assert.match(html, /成交净现金流/);
});
test("evaluation reports pending and non-executable signals with separate price and execution results", () => {
  const html = renderToStaticMarkup(
    <EvaluationResult
      item={{
        id: "review",
        taskId: "a",
        verificationTaskId: "v",
        workflowId: "chan-theory",
        version: "1",
        symbol: "600519.SH",
        asOf: "2026-11-20",
        horizon: 5,
        feeBps: 3,
        slippageBps: 5,
        summary: {
          total: 1,
          matured: 0,
          pending: 1,
          unavailable: 0,
          simulated: 0,
          meanObservedPct: null,
          meanScenarioPct: null,
        },
        rows: [
          {
            signalId: "s",
            label: "观察点",
            confirmedAt: "2026-11-19",
            entryDate: null,
            exitDate: null,
            status: "pending",
            observedPct: null,
            scenarioPct: null,
            reason: "后续行情不足",
          },
        ],
        notes: [],
      }}
    />,
  );
  for (const v of ["后续行情不足", "待到期", "费用", "滑点", "2026-11-19"]) assert.ok(html.includes(v), v);
});

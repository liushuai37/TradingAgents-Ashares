import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultDatasetFrom, planDataset, TUSHARE_DATASETS } from "../src/data/ashares/catalog.js";

const window = { symbol: "000001.SZ", from: "2026-09-01", to: "2026-12-01", asOf: "2026-09-30" };

test("each dataset projects its own documented columns and names a dated observation or snapshot", () => {
  for (const item of Object.values(TUSHARE_DATASETS)) {
    assert.ok(item.docId > 0 && item.description && item.scope);
    assert.equal(item.fields.length, new Set(item.fields).size);
    assert.ok(item.dateField === null || item.fields.includes(item.dateField));
  }
  const plan = planDataset("daily", window);
  assert.deepEqual(plan.params, { ts_code: "000001.SZ", start_date: "20260901", end_date: "20260930" });
  const row = { ts_code: window.symbol, trade_date: "20260929", close: 0, extension: "unknown" };
  const picked = plan.select([
    row,
    { ...row, trade_date: "20260930" },
    { ...row, trade_date: "20261001" },
    { ...row, trade_date: "20260931" },
    { ...row, ts_code: "000002.SZ" },
  ]);
  assert.deepEqual(
    picked.map((r) => r.trade_date),
    ["20260930", "20260929"],
  );
  assert.equal(picked[0]?.close, 0);
  assert.equal(picked[0]?.vol, null);
  assert.ok(picked[0]);
  assert.equal("extension" in picked[0], false);
});

test("window defaults follow disclosure frequency and the leaderboard accepts only one day", () => {
  assert.equal(defaultDatasetFrom("dividend", "2026-09-30"), "2025-09-30");
  assert.equal(defaultDatasetFrom("top_list", "2026-09-30"), "2026-09-30");
  assert.equal(defaultDatasetFrom("daily", "2026-09-30"), "2026-08-31");
  assert.throws(() => defaultDatasetFrom("daily", "2026-02-30"), { kind: "invalid" });
});

test("delayed publications exclude same-day balances and Shenzhen Friday balances over the weekend", () => {
  const row = { ts_code: window.symbol, trade_date: "20260925", rzye: 700 };
  for (const asOf of ["2026-09-25", "2026-09-26", "2026-09-27"]) {
    assert.equal(planDataset("margin_detail", { ...window, asOf }).select([row]).length, 0);
  }
  assert.equal(planDataset("margin_detail", { ...window, asOf: "2026-09-28" }).select([row]).length, 1);
  const csi = { ts_code: "930609.CSI", trade_date: "20260929", close: 100 };
  assert.equal(
    planDataset("index_daily", { ...window, symbol: csi.ts_code, asOf: "2026-09-29" }).select([csi]).length,
    0,
  );
});

test("current metadata, exchange calendars, industry and one-day leaderboards obey their distinct scopes", () => {
  assert.throws(() => planDataset("toString", window), { kind: "invalid" });
  assert.throws(
    () => planDataset("stock_basic", { ...window, asOf: "2000-01-01", to: "2000-01-01", from: "2000-01-01" }),
    { kind: "unsupported" },
  );
  assert.throws(() => planDataset("top_list", window), { kind: "invalid" });
  const day = { ...window, from: window.asOf };
  assert.deepEqual(planDataset("daily", day).params, { ts_code: window.symbol, trade_date: "20260930" });
  assert.deepEqual(planDataset("top_list", day).params, { ts_code: window.symbol, trade_date: "20260930" });
  const cal = planDataset("trade_cal", window);
  assert.equal(cal.params.exchange, "SZSE");
  for (const exchange of ["SSE", "SZSE"]) {
    const plan = planDataset("trade_cal", { ...window, symbol: exchange });
    assert.equal(plan.params.exchange, exchange);
    assert.equal(plan.select([{ exchange, cal_date: "20260930" }]).length, 1);
  }
  assert.equal(planDataset("trade_cal", { ...window, symbol: "" }).params.exchange, "SSE");
  assert.throws(() => planDataset("trade_cal", { ...window, symbol: "BSE" }), { kind: "invalid" });
  assert.equal(cal.select([{ exchange: "SSE", cal_date: "20260930" }]).length, 0);
  assert.throws(() => planDataset("sw_daily", window), { kind: "invalid" });
  assert.throws(() => planDataset("daily", { ...window, symbol: "000001.SZ,000002.SZ" }), {
    kind: "invalid",
  });
  assert.equal(
    planDataset("index_weight", { ...window, symbol: "000300.SH" }).params.index_code,
    "000300.SH",
  );
});

test("financial statement availability waits for both disclosures while quarterly windows use announcement dates", () => {
  const plan = planDataset("income", window);
  const row = {
    ts_code: window.symbol,
    end_date: "20260630",
    ann_date: "20260918",
    f_ann_date: "20260922",
    revenue: 7,
  };
  assert.equal(
    plan.select([
      row,
      { ...row, f_ann_date: "20261002" },
      { ...row, ann_date: "20261001" },
      { ...row, f_ann_date: "invalid" },
    ]).length,
    1,
  );
  const ratios = planDataset("fina_indicator", window);
  assert.equal(ratios.params.start_date, undefined);
  assert.equal(ratios.params.end_date, "20260930");
  assert.equal(ratios.select([{ ...row, ann_date: "20260831" }, row, { ...row, ann_date: null }]).length, 1);
  const forecast = planDataset("forecast", window);
  assert.equal(forecast.select([{ ...row, end_date: "20261231" }]).length, 1);
});

test("a later dividend implementation cannot leak final amounts and dates into an earlier observation", () => {
  const plan = planDataset("dividend", window);
  assert.deepEqual(plan.params, { ts_code: window.symbol });
  const row = {
    ts_code: window.symbol,
    ann_date: "20260602",
    end_date: "20251231",
    div_proc: "实施",
    imp_ann_date: "20260923",
    cash_div_tax: 0.5,
    ex_date: "20261008",
  };
  const result = plan.select([
    row,
    { ...row, imp_ann_date: "20261001" },
    { ...row, imp_ann_date: null },
    { ...row, div_proc: "预案" },
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.ex_date, null);
  assert.equal(result[0]?.cash_div_tax, 0.5);
});

test("announcement timestamps and brokerage revisions gate the visible version, and repurchases use only one announcement day", () => {
  const news = planDataset("anns_d", window);
  const ordinary = {
    ts_code: window.symbol,
    ann_date: "20260930",
    title: "公告",
    rec_time: "2026-09-30 18:00:00",
  };
  assert.equal(news.select([ordinary, { ...ordinary, rec_time: "2026-09-30T19:00:00Z" }]).length, 1);
  assert.equal(news.fields.includes("url"), false);
  const reports = planDataset("report_rc", window);
  const broker = {
    ts_code: window.symbol,
    report_date: "20260831",
    create_time: "2026-09-21 09:02:00",
    quarter: "2027Q4",
  };
  assert.equal(
    reports.select([
      { ...broker, report_date: "20260901" },
      { ...broker, report_date: "20260902", create_time: "2026-10-01 00:00:00" },
    ]).length,
    1,
  );
  const buyback = planDataset("repurchase", { ...window, from: window.asOf });
  assert.deepEqual(buyback.params, { ann_date: "20260930" });
  assert.throws(() => planDataset("repurchase", window), { kind: "invalid" });
  const done = {
    ts_code: window.symbol,
    ann_date: "20260930",
    end_date: "20260920",
    proc: "实施",
    amount: 300,
  };
  assert.equal(
    buyback.select([
      done,
      { ...done, ts_code: "300451.SZ" },
      { ...done, proc: "董事会预案" },
      { ...done, end_date: "20261001" },
    ]).length,
    1,
  );
});

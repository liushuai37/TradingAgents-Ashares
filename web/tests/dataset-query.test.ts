import assert from "node:assert/strict";
import { test } from "node:test";
import { TUSHARE_DATASETS } from "../../src/data/ashares/catalog";
import { carryQueryWindow, queryDraft, queryParams, researchSeed, shanghaiToday } from "../src/dataset-query";

const today = "2026-11-27";
const current = { id: "stock_basic", ...TUSHARE_DATASETS.stock_basic };
const single = { id: "top_list", ...TUSHARE_DATASETS.top_list };
const daily = { id: "daily", ...TUSHARE_DATASETS.daily };
const industry = { id: "sw_daily", ...TUSHARE_DATASETS.sw_daily };
const market = { id: "trade_cal", ...TUSHARE_DATASETS.trade_cal };

test("switching through today's company profile retains the analyst's historical date range", () => {
  const historical = queryDraft(
    daily,
    new URLSearchParams("asOf=2026-09-30&from=2026-09-01&limit=12"),
    today,
  );
  const window = carryQueryWindow({}, daily.window, historical, today);
  assert.deepEqual(window, { asOf: "2026-09-30", from: "2026-09-01", limit: 12 });
  assert.deepEqual(
    carryQueryWindow(window, current.window, { ...historical, asOf: today, from: "" }, today),
    window,
  );
  assert.deepEqual(carryQueryWindow(window, single.window, { ...historical, asOf: "2026-08-01" }, today), {
    asOf: "2026-08-01",
    limit: 12,
  });
});

test("a remembered selection fills a fresh form while an explicit link or replay retains its own scope", () => {
  const draft = (query: string) => queryDraft(daily, new URLSearchParams(query), today, "300750.SZ");
  assert.equal(draft("").symbol, "300750.SZ");
  assert.equal(draft("symbol=600519.SH").symbol, "600519.SH");
  assert.equal(draft("symbol=").symbol, "");
  assert.equal(draft("run=1").symbol, "000001.SZ");
});

test("indices from the Tushare master list can be used for index data queries", () => {
  const item = { id: "index_daily", ...TUSHARE_DATASETS.index_daily };
  for (const symbol of ["000012CNY030.CSI", "39926401.CNI", "899050.BJ"]) {
    assert.equal(
      queryParams(item, queryDraft(item, new URLSearchParams({ symbol }), today), today).symbol,
      symbol,
    );
  }
});

test("historical listings keep the original identifier from the Tushare master list", () => {
  const form = queryDraft(daily, new URLSearchParams("symbol=T600018.SH"), today);
  assert.equal(queryParams(daily, form, today).symbol, "T600018.SH");
  assert.throws(() => queryParams(daily, { ...form, symbol: "T600018.SZ" }, today));
});

test("the catalogue gives different instruments and windows a valid first request", () => {
  const link = new URLSearchParams("asOf=2026-09-30&from=2010-01-01");
  assert.equal(queryDraft(current, link, today).asOf, today);
  const oneDay = queryParams(single, queryDraft(single, link, today), today);
  assert.equal(oneDay.from, "2026-09-30");
  assert.equal(queryDraft(industry, new URLSearchParams(), today).symbol, "801780.SI");
  const calendar = queryParams(market, queryDraft(market, new URLSearchParams(), today), today);
  assert.equal(calendar.symbol, "SSE");
  assert.equal(calendar.from, undefined);
});

test("the calendar selector maps shared stock-code links to explicit exchange identifiers", () => {
  for (const [input, expected] of [
    ["600519.SH", "SSE"],
    ["", "SSE"],
    ["SZSE", "SZSE"],
    ["000001.sz", "SZSE"],
  ]) {
    const draft = queryDraft(market, new URLSearchParams({ symbol: input }), today);
    assert.equal(draft.symbol, expected);
    assert.equal(queryParams(market, draft, today).symbol, expected);
  }
  const bad = queryDraft(market, new URLSearchParams({ symbol: "BSE" }), today);
  assert.throws(() => queryParams(market, bad, today));
});

test("empty URL values remain editable and Shanghai today crosses the UTC boundary at 16:00", () => {
  const draft = queryDraft(daily, new URLSearchParams("symbol=&asOf=&limit="), today);
  assert.deepEqual(draft, { symbol: "", asOf: "", from: "", limit: "" });
  assert.throws(() =>
    queryParams(current, { ...draft, symbol: "000001.SZ", limit: "1", asOf: "2026-11-26" }, today),
  );
  assert.equal(shanghaiToday(Date.parse("2026-11-26T15:59:59.999Z")), "2026-11-26");
  assert.equal(shanghaiToday(Date.parse("2026-11-26T16:00:00.000Z")), "2026-11-27");
});

test("shared query conditions normalize stock codes and reject invalid dates, ranges and limits before reaching the API", () => {
  const form = queryDraft(
    daily,
    new URLSearchParams("symbol=300750.sz&asOf=2026-09-30&from=2026-09-01&limit=7"),
    today,
  );
  assert.deepEqual(queryParams(daily, form, today), {
    dataset: "daily",
    symbol: "300750.SZ",
    asOf: "2026-09-30",
    from: "2026-09-01",
    limit: 7,
  });
  for (const count of ["1", "200"])
    assert.equal(queryParams(daily, { ...form, limit: count }, today).limit, Number(count));
  assert.equal(queryParams(daily, { ...form, from: today, asOf: today }, today).asOf, today);
  for (const change of [
    { asOf: "2026-11-28" },
    { from: "2026-10-01" },
    { asOf: "2026-02-30" },
    { limit: "201" },
    { limit: "0" },
    { limit: "" },
    { symbol: "AAPL" },
    { symbol: "" },
    { limit: "1.1" },
  ]) {
    assert.throws(() => queryParams(daily, { ...form, ...change }, today));
  }
  assert.throws(() => queryParams(industry, { ...form, symbol: "000001.SZ" }, today));
});

test("research drafts retain the returned observation scope and date without sending index identifiers as stock codes", () => {
  const result = {
    dataset: "daily",
    source: "Tushare",
    label: "个股日线",
    symbol: "000001.SZ",
    from: "2026-09-01",
    asOf: "2026-09-30",
    fields: [],
    rows: [[]],
    description: "金额为元",
    matched: 1,
    truncated: false,
  };
  const equity = researchSeed(daily, result, 50);
  assert.deepEqual([equity.mode, equity.symbol, equity.date], ["tushare", "000001.SZ", "2026-09-30"]);
  assert.match(equity.question, /daily/);
  assert.match(equity.question, /2026-09-01/);
  const sector = researchSeed(
    industry,
    { ...result, label: industry.label, dataset: industry.id, symbol: "801780.SI" },
    7,
  );
  assert.equal(sector.symbol, "");
  assert.match(sector.question, /801780.SI/);
  assert.match(sector.question, /7/);
  const calendar = researchSeed(
    market,
    { ...result, dataset: "trade_cal", label: market.label, symbol: "SZSE" },
    10,
  );
  assert.equal(calendar.symbol, "");
  assert.match(calendar.question, /深交所/);
});

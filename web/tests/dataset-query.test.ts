import assert from "node:assert/strict";
import { test } from "node:test";
import { TUSHARE_DATASETS } from "../../src/data/ashares/catalog";
import { queryDraft, queryParams, researchSeed, shanghaiToday } from "../src/dataset-query";

const today = "2026-11-27";
const current = { id: "stock_basic", ...TUSHARE_DATASETS.stock_basic };
const single = { id: "top_list", ...TUSHARE_DATASETS.top_list };
const daily = { id: "daily", ...TUSHARE_DATASETS.daily };
const industry = { id: "sw_daily", ...TUSHARE_DATASETS.sw_daily };
const market = { id: "trade_cal", ...TUSHARE_DATASETS.trade_cal };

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

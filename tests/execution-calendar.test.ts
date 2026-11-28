import { test } from "bun:test";
import assert from "node:assert/strict";
import { executionCalendar } from "../src/data/ashares/execution-calendar.js";
import { marketTradingDays, watchCalendar } from "../src/data/ashares/market-calendar.js";

test("execution constraints bind venue, dates, real limits and ambiguous suspension records", async () => {
  const payloads: Record<string, unknown[]> = {
    trade_cal: [
      ["SZSE", "20261117", 1, null],
      ["SZSE", "20261118", 1, null],
    ],
    stk_limit: [["000001.SZ", "20261117", 12, 10]],
    suspend_d: [["000001.SZ", "20261118", "R", "盘中"]],
  };
  const source = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { api_name, params, fields } = JSON.parse(String(init?.body));
    if (api_name === "trade_cal") assert.equal(params.exchange, "SZSE");
    else assert.equal(params.ts_code, "000001.SZ");
    return Response.json({ code: 0, data: { fields: fields.split(","), items: payloads[api_name] } });
  };
  const result = await executionCalendar("tushare", "000001.SZ", "2026-11-17", "2026-11-18", {
    token: "fixture",
    fetch: source as typeof fetch,
  });
  assert.deepEqual(result.sessions, [
    { date: "2026-11-17", upper: 12, lower: 10, suspended: false },
    { date: "2026-11-18", upper: null, lower: null, suspended: null },
  ]);
  assert.equal(result.complete, true);
});
test("a missing suspension feed preserves the verified calendar and blocks assumed executions", async () => {
  const source = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { api_name, fields } = JSON.parse(String(init?.body));
    if (api_name === "suspend_d") return Response.json({ code: -2001, msg: "no access" });
    const rows =
      api_name === "trade_cal" ? [["SSE", "20261117", 1, null]] : [["600519.SH", "20261117", 12, 10]];
    return Response.json({ code: 0, data: { fields: fields.split(","), items: rows } });
  };
  const data = await executionCalendar("tushare", "600519.SH", "2026-11-17", "2026-11-17", {
    token: "fixture",
    fetch: source as typeof fetch,
  });
  assert.equal(data.complete, true);
  assert.equal(data.sessions[0]?.suspended, null);
  assert.equal(data.sessions[0]?.upper, 12);
});
test("offline constraints declare their synthetic window and never synthesize an exchange holiday", async () => {
  const result = await executionCalendar("offline", "600519.SH", "2026-11-16", "2026-11-21");
  assert.equal(result.sessions.length, 5);
  assert.equal(result.sessions[1]?.upper, 111.1);
  assert.equal(result.sessions.at(-1)?.date, "2026-11-20");
  assert.match(result.source, /合成/);
});

const yearEnd = [
  ["SSE", "20261229", 1, null],
  ["SSE", "20261230", 1, null],
  ["SSE", "20261231", 1, null],
  ["SSE", "20270101", 0, null],
];
const calendarRange = { from: "2026-12-29", asOf: "2027-01-05" };
function sseCalendar(rows: unknown[][], more = false) {
  const source = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { api_name, fields, params } = JSON.parse(String(init?.body));
    assert.equal(api_name, "trade_cal");
    assert.deepEqual(params, { exchange: "SSE", start_date: "20261229", end_date: "20270105" });
    return Response.json({ code: 0, data: { fields: fields.split(","), items: rows, has_more: more } });
  };
  return { token: "fixture", fetch: source as typeof fetch };
}

test("watch calendar returns only published SSE sessions including the known future prefix", async () => {
  const result = await watchCalendar(calendarRange, sseCalendar([...yearEnd].reverse()), "2026-12-30");
  assert.deepEqual(result.sessions, ["2026-12-29", "2026-12-30", "2026-12-31"]);
  const noNext = await watchCalendar(calendarRange, sseCalendar(yearEnd.slice(0, 2)), "2026-12-30");
  assert.deepEqual(noNext.sessions, ["2026-12-29", "2026-12-30"]);
  // Existing historical calculations still require coverage up to their exact end date.
  await assert.rejects(marketTradingDays(calendarRange, sseCalendar(yearEnd)), { kind: "unavailable" });
});

test("watch calendar refuses incomplete history, interior future gaps and truncated responses", async () => {
  for (const rows of [
    yearEnd.slice(1),
    yearEnd.slice(0, 1),
    yearEnd.filter((_, i) => i !== 1),
    yearEnd.filter((_, i) => i !== 2),
  ]) {
    await assert.rejects(watchCalendar(calendarRange, sseCalendar(rows), "2026-12-30"), {
      kind: "unavailable",
    });
  }
  await assert.rejects(watchCalendar(calendarRange, sseCalendar(yearEnd, true), "2026-12-30"), {
    kind: "unavailable",
  });
});

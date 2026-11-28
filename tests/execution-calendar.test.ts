import { test } from "bun:test";
import assert from "node:assert/strict";
import { executionCalendar } from "../src/data/ashares/execution-calendar.js";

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

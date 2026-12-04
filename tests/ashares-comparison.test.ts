import assert from "node:assert/strict";
import { test } from "node:test";
import { type ComparisonQuery, queryComparison } from "../src/data/ashares/comparison.js";

const query: ComparisonQuery = {
  mode: "tushare",
  symbol: "600519.SH",
  benchmark: "000300.SH",
  from: "2026-11-16",
  asOf: "2026-11-20",
};
type Fields = Record<string, string | number | null>;
const member = (code: string, start: string, end: string | null, newest: "Y" | "N") => ({
  ts_code: query.symbol,
  l1_code: code,
  l1_name: code === "801120.SI" ? "食品饮料" : "其他",
  in_date: start,
  out_date: end,
  is_new: newest,
});
function records(ts_code: string, key: string, values: (number | null)[]): Fields[] {
  return values.map((v, i) => ({ ts_code, trade_date: String(20261116 + i), [key]: v }));
}
function gateway(overrides: Record<string, Fields[]> = {}) {
  const tables: Record<string, Fields[]> = {
    daily: records(query.symbol, "close", [100, 50, null, 54, 55]),
    adj_factor: records(query.symbol, "adj_factor", [1, 2, 2, null, 2]),
    index_daily: records(query.benchmark, "close", [200, 204, 202, 208, 210]),
    sw_daily: records("801120.SI", "close", [400, 412, 404, 400, 408]),
    Y: [member("801780.SI", "20261121", null, "Y")],
    N: [member("801120.SI", "20150101", "20261121", "N")],
    ...overrides,
  };
  const calls: { api_name: string; params: Record<string, string> }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body));
    calls.push(req);
    const fields = String(req.fields).split(",").reverse();
    const rows = tables[req.api_name === "index_member_all" ? req.params.is_new : req.api_name];
    assert.ok(rows);
    return Response.json({
      code: 0,
      data: { fields, items: [...rows].reverse().map((row) => fields.map((key) => row[key] ?? null)) },
    });
  };
  return { options: { token: "fixture", fetch }, calls };
}

test("the same observed baseline handles corporate actions, missing stock observations and an archived industry", async () => {
  const { options, calls } = gateway();
  const result = await queryComparison(query, options);
  assert.equal(result.industry.code, "801120.SI");
  assert.equal(result.industry.selection, "historical");
  assert.equal(result.industry.membershipSource, "index_member_all");
  assert.deepEqual(result.industry.periods, [{ from: "2015-01-01", toExclusive: null }]);
  assert.equal(result.source, "Tushare");
  assert.deepEqual(
    result.points.map((p) => p.stockPct),
    [0, 0, null, null, 10],
  );
  assert.deepEqual(
    result.points.map((p) => p.stockClose),
    [100, 50, null, 54, 55],
  );
  assert.deepEqual(
    result.points.map((p) => p.adjFactor),
    [1, 2, 2, null, 2],
  );
  assert.deepEqual(result.summary, {
    stockPct: 10,
    industryPct: 2,
    benchmarkPct: 5,
    excessIndustryPp: 8,
    excessBenchmarkPp: 5,
  });
  assert.deepEqual(
    calls
      .filter((c) => c.api_name === "index_member_all")
      .map((c) => c.params.is_new)
      .sort(),
    ["N", "Y"],
  );
  for (const call of calls.filter((c) => c.api_name !== "index_member_all")) {
    assert.equal(call.params.start_date, "20261116");
    assert.equal(call.params.end_date, "20261120");
  }
});

test("manual industry skips membership, selects common endpoints and carries raw values outside them", async () => {
  const { options, calls } = gateway({
    sw_daily: records("801120.SI", "close", [null, 400, 402, 408, null]),
  });
  const result = await queryComparison(
    { ...query, industry: "801120.SI" },
    gateway({
      sw_daily: records("801120.SI", "close", [null, 400, 402, 408, null]),
      adj_factor: records(query.symbol, "adj_factor", [1, 2, 2, 2, 2]),
    }).options,
  );
  assert.deepEqual([result.baseDate, result.endDate], ["2026-11-17", "2026-11-19"]);
  assert.equal(result.points[0]?.stockClose, 100);
  assert.equal(result.points[0]?.stockPct, null);
  assert.equal(result.points.at(-1)?.benchmarkPct, null);
  assert.equal(result.industry.selection, "manual");
  assert.equal(result.industry.periods, undefined);
  assert.equal(result.industry.membershipSource, undefined);
  await assert.rejects(queryComparison({ ...query, industry: "801120.SI" }, options), { kind: "no_data" });
  assert.equal(
    calls.some((c) => c.api_name === "index_member_all"),
    false,
  );
});

test("a change of historical SW sector, overlapping sectors, or insufficient dates asks for a fixed industry", async () => {
  for (const N of [
    [member("801120.SI", "20150101", "20261118", "N"), member("801780.SI", "20261118", "20261121", "N")],
    [member("801120.SI", "20150101", "20261121", "N"), member("801780.SI", "20261118", "20261121", "N")],
    [member("801120.SI", "20150101", "20261118", "N")],
  ]) {
    await assert.rejects(queryComparison(query, gateway({ N }).options), {
      details: { code: "industry_required", source: "Tushare" },
    });
  }
});

test("offline observations have no transport and only cover the labelled synthetic sample", async () => {
  const offline = { ...query, mode: "offline" as const };
  const { options, calls } = gateway();
  const r = await queryComparison(offline, options);
  assert.match(r.source, /合成/);
  assert.deepEqual(
    r.points.map((p) => p.date),
    ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20"],
  );
  assert.equal(r.summary.industryPct, 2);
  assert.equal(r.summary.benchmarkPct, 1);
  assert.equal(r.industry.membershipSource, undefined);
  assert.equal(r.industry.periods, undefined);
  assert.equal(r.points.length, 5);
  assert.ok(Math.abs(r.summary.stockPct - 3.96039604) < 1e-7);
  assert.equal(calls.length, 0);
  await assert.rejects(queryComparison({ ...offline, symbol: "000001.SZ" }, options), { kind: "no_data" });
  await assert.rejects(queryComparison({ ...query, from: "2020-01-01" }, options), { kind: "invalid" });
});

test("a current industry needs a valid entry date; removal is exclusive and gaps stay unclassified", async () => {
  const current = member("801120.SI", "20261116", null, "Y");
  const data = await queryComparison(query, gateway({ Y: [current], N: [] }).options);
  assert.equal(data.industry.name, "食品饮料");
  for (const invalid of [
    { Y: [{ ...current, in_date: null }], N: [] },
    { Y: [{ ...current, is_new: "N" }], N: [] },
    { Y: [{ ...current, out_date: "20261331" }], N: [] },
    { Y: [{ ...current, l1_code: "123" }], N: [] },
    { Y: [{ ...current, in_date: "20261119" }], N: [member("801120.SI", "20180101", "20261118", "N")] },
  ])
    await assert.rejects(queryComparison(query, gateway(invalid).options), {
      kind: "invalid",
      details: { source: "Tushare", code: "industry_required" },
    });
  const missing = await queryComparison(
    query,
    gateway({ Y: [{ ...current, l1_name: null }], N: [] }).options,
  );
  assert.equal(missing.industry.name, missing.industry.code);
});

test("the membership evidence excludes redundant intervals and future removal dates", async () => {
  const { options } = gateway({
    N: [
      member("801120.SI", "20150101", "20261118", "N"),
      member("801120.SI", "20160101", "20261125", "N"),
      member("801120.SI", "20160101", "20261125", "N"),
      member("801120.SI", "20261117", "20261231", "N"),
    ],
  });
  const result = await queryComparison(query, options);
  assert.deepEqual(result.industry.periods, [{ from: "2016-01-01", toExclusive: null }]);
  assert.equal(result.industry.membershipSource, "index_member_all");
  const beyondCutoff = await queryComparison(
    query,
    gateway({
      N: [member("801120.SI", "20160101", "20261125", "N"), member("801120.SI", "20170101", "20270110", "N")],
    }).options,
  );
  assert.deepEqual(beyondCutoff.industry.periods, result.industry.periods);
});

test("absent records preserve independently available index returns and bounded range checks include both ends", async () => {
  const { options } = gateway({
    daily: records(query.symbol, "close", [100, 50, null, 54, 55]).filter((_r, i) => i !== 2),
    index_daily: records(query.benchmark, "close", [200, 204, null, 208, 210]).filter((_r, i) => i !== 2),
    adj_factor: records(query.symbol, "adj_factor", [1, 2, 2, null, 2]).filter((_r, i) => i !== 3),
  });
  const result = await queryComparison({ ...query, symbol: "600519.sh", benchmark: "000300.sh" }, options);
  const third = result.points[2];
  assert.equal(third?.benchmarkPct, null);
  assert.equal(third?.stockClose, null);
  assert.equal(third?.industryPct, 1);
  assert.equal(result.points[3]?.adjFactor, null);
  assert.deepEqual(result.query, query);
  const sample = { ...query, mode: "offline" as const };
  await assert.rejects(queryComparison({ ...sample, industry: "801780.SI" }), { kind: "no_data" });
  await assert.rejects(queryComparison({ ...sample, benchmark: "000001.SH" }), { kind: "no_data" });
  assert.equal((await queryComparison({ ...sample, from: "2025-11-20" })).points.length, 5);
  await assert.rejects(queryComparison({ ...sample, from: "2025-11-19" }), { kind: "invalid" });
});

test("the historical industry remains valid across uninterrupted lower-tier changes, future membership is excluded", async () => {
  const { options } = gateway({
    Y: [member("801780.SI", "20270101", null, "Y")],
    N: [
      member("801120.SI", "20261116", "20261118", "N"),
      member("801120.SI", "20261118", "20261121", "N"),
      { ...member("801780.SI", "20261117", "20261121", "N"), ts_code: "000001.SZ" },
    ],
  });
  const resolved = (await queryComparison(query, options)).industry;
  assert.equal(resolved.code, "801120.SI");
  assert.deepEqual(resolved.periods, [
    { from: "2026-11-16", toExclusive: "2026-11-18" },
    { from: "2026-11-18", toExclusive: null },
  ]);
  await assert.rejects(
    queryComparison(query, gateway({ N: [member("801120.SI", "20261116", "20261120", "N")] }).options),
    { kind: "invalid" },
  );
});
test("late-published benchmark bars do not contribute to the as-of date; duplicate raw quotes invalidate the answer", async () => {
  const bench = "000300.CSI";
  const q = { ...query, benchmark: bench, industry: "801120.SI" };
  const { options } = gateway({
    index_daily: records(bench, "close", [200, 204, 202, 208, 210]),
    adj_factor: records(query.symbol, "adj_factor", [1, 2, 2, 2, 2]),
  });
  const result = await queryComparison(q, options);
  assert.equal(result.endDate, "2026-11-19");
  assert.equal(result.points.at(-1)?.benchmarkClose, null);
  await assert.rejects(
    queryComparison(
      query,
      gateway({
        daily: [...records(query.symbol, "close", [100, 103]), ...records(query.symbol, "close", [105])],
      }).options,
    ),
    { kind: "unavailable" },
  );
});
test("membership errors give a manual selection option but never masquerade as data or hide rate limits", async () => {
  for (const [code, kind] of [
    [2002, "invalid"],
    [429, "rate_limited"],
  ] as const) {
    const fetch: typeof globalThis.fetch = async () => Response.json({ code, msg: "provider message" });
    await assert.rejects(queryComparison(query, { token: "fixture", fetch }), { kind });
  }
  const partial: typeof globalThis.fetch = async () =>
    Response.json({ code: 0, data: { fields: [], items: [], has_more: true } });
  await assert.rejects(queryComparison(query, { token: "fixture", fetch: partial }), {
    details: { source: "Tushare", code: "industry_required" },
  });
  const ambiguous: typeof globalThis.fetch = async () =>
    Response.json({ code: 0, data: { fields: ["ts_code"], items: [[query.symbol]] } });
  await assert.rejects(queryComparison(query, { token: "fixture", fetch: ambiguous }), {
    details: { source: "Tushare", code: "industry_required" },
  });
});
test("invalid period, names and mode are rejected before provider work", async () => {
  const { options, calls } = gateway();
  for (const bad of [
    { mode: "other" },
    { symbol: "000001" },
    { from: "2026-06-31" },
    { asOf: "9999-01-01" },
    { from: "2026-11-21" },
    { industry: "BANK" },
    { benchmark: "SSE" },
  ]) {
    await assert.rejects(queryComparison({ ...query, ...bad } as ComparisonQuery, options), {
      kind: "invalid",
    });
  }
  assert.equal(calls.length, 0);
});

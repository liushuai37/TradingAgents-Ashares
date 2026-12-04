import { expect, test } from "bun:test";
import { BREADTH, breadthObservation, queryBreadth } from "../src/data/ashares/breadth.js";

const query = { mode: "tushare", from: "2026-09-18", asOf: "2026-09-20" } as const;
const day = "20260918";
const calendar = [
  [day, 1],
  ["20260919", 0],
  ["20260920", 0],
];
type Page = { rows: unknown[][]; more?: boolean };
function provider(pages: Page[], days = calendar, exchange = "SSE") {
  const calls: { api_name: string; params: Record<string, string | number> }[] = [];
  const fetcher: typeof fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const call = JSON.parse(String(init?.body));
      calls.push(call);
      const cal = call.api_name === "trade_cal";
      const page: Page = cal ? { rows: days.map((d) => [exchange, ...d]) } : (pages.shift() ?? { rows: [] });
      const data = {
        fields: cal ? ["exchange", "cal_date", "is_open"] : ["ts_code", "trade_date", "pct_chg", "amount"],
        items: page.rows,
        has_more: page.more,
      };
      return Response.json({ code: 0, data });
    },
    { preconnect: fetch.preconnect },
  );
  return { options: { token: "local-test", fetch: fetcher }, calls };
}
const bar = (code: string, pct: number | null, amount: number | null, date = day) => [
  code,
  date,
  pct,
  amount,
];

test("historical breadth uses each day's quotes, paginates, and splits missing direction from missing turnover", async () => {
  const { options, calls } = provider([
    { rows: [bar("600010.SH", 2, 40000), bar("000009.SZ", 0, 20000)], more: true },
    {
      rows: [
        bar("920001.BJ", -3, 40000),
        bar("600011.SH", null, 0),
        bar("900001.SH", 1, 9999),
        bar("200010.SZ", 1, 9999),
      ],
    },
  ]);
  const result = await queryBreadth(query, options);
  expect(BREADTH.parse(result)).toEqual(result);
  expect(result.points).toEqual([
    {
      date: query.from,
      stats: {
        quoted: 4,
        advancing: 1,
        declining: 1,
        unchanged: 1,
        missingChange: 1,
        advancePct: 100 / 3,
        netAdvancing: 0,
        amountYi: 1,
        missingAmount: 0,
      },
    },
  ]);
  expect(calls.map((c) => c.api_name)).toEqual(["trade_cal", "daily", "daily"]);
  expect(calls[2]?.params.offset).toBe(2);
  expect(calls[1]?.params).not.toHaveProperty("ts_code");
  expect(breadthObservation(result)).toContain("上涨 1 家");
});

test("missing fields and an empty trading-day response do not become zero turnover or unchanged securities", async () => {
  const q = { ...query, asOf: "2026-09-19" };
  const { options } = provider(
    [{ rows: [bar("600010.SH", null, null)] }, { rows: [] }],
    [
      [day, 1],
      ["20260919", 1],
    ],
  );
  const r = await queryBreadth(q, options);
  expect(r.points[0]?.stats).toMatchObject({
    missingChange: 1,
    missingAmount: 1,
    amountYi: null,
    advancePct: null,
    netAdvancing: null,
  });
  expect(r.points[1]).toEqual({ date: q.asOf, stats: null });
  expect(breadthObservation(r)).toContain("缺少");
});

test("truncated repeats, crossed dates, and missing calendar days cannot produce a breadth estimate", async () => {
  const rows = [bar("600010.SH", 0, 0)];
  for (const backend of [
    provider([{ rows, more: true }, { rows }]),
    provider([{ rows: [bar("600010.SH", 0, 0, "20260919")] }]),
    provider([{ rows }], [[day, 1]]),
  ])
    await expect(queryBreadth(query, backend.options)).rejects.toMatchObject({ kind: "unavailable" });
});

test("sample uses fixed observations and respects source, period, and trading calendar limits", async () => {
  const r = await queryBreadth({ mode: "offline", from: "2026-11-16", asOf: "2026-11-20" });
  expect(r.points).toHaveLength(5);
  expect(r.source).toContain("离线");
  expect(r.points[4]?.stats?.advancing).toBe(4);
  expect(breadthObservation(r)).toContain("从 2026-11-16 的 50.00% 变为 2026-11-20 的 80.00%");
  expect(BREADTH.parse(r)).toEqual(r);
  await expect(queryBreadth({ ...query, from: "2026-08-01" })).rejects.toMatchObject({ kind: "invalid" });
  await expect(queryBreadth({ ...query, mode: "offline" })).rejects.toMatchObject({ kind: "no_data" });
  await expect(
    queryBreadth(
      query,
      provider(
        [],
        calendar.map(([d]) => [d, 0]),
      ).options,
    ),
  ).rejects.toMatchObject({ kind: "no_data" });
});

test("refuses a provider that promises another page but returns none", async () => {
  const p = provider([{ rows: [bar("600010.SH", 1, 5)], more: true }, { rows: [] }]);
  await expect(queryBreadth(query, p.options)).rejects.toMatchObject({ kind: "unavailable" });
});

test("validates the calendar exchange before counting quotes", async () => {
  const p = provider([{ rows: [bar("600010.SH", 1, 5)] }], calendar, "SZSE");
  await expect(queryBreadth(query, p.options)).rejects.toMatchObject({ kind: "unavailable" });
  expect(p.calls.map((c) => c.api_name)).toEqual(["trade_cal"]);
});

import { expect, test } from "bun:test";
import { queryRotation, rotationObservation } from "../src/data/ashares/rotation";

const query = { mode: "tushare" as const, from: "2026-09-03", asOf: "2026-09-07" };
const codes = Array.from({ length: 31 }, (_, i) => `${801010 + i}.SI`);
type Reply = { fields: string[]; items: unknown[][]; has_more?: boolean };
type Edit = (method: string, params: Record<string, string>, data: Reply) => void;
function gateway(edit?: Edit) {
  const calls: { api_name: string; params: Record<string, string> }[] = [];
  const fake: typeof fetch = Object.assign(
    async (_input: unknown, init?: RequestInit) => {
      const { api_name, fields, params } = JSON.parse(String(init?.body));
      calls.push({ api_name, params });
      let items: unknown[][] = [];
      if (api_name === "index_classify") items = codes.map((code, i) => [code, "一级" + i, "L1"]);
      if (api_name === "trade_cal")
        items = Array.from({ length: 5 }, (_, i) => [
          "SSE",
          "2026090" + (3 + i),
          [1, 1, 0, 0, 1][i],
          "20260902",
        ]);
      if (api_name === "sw_daily")
        items = ["20260903", "20260904", "20260907", "20260908"].map((date, i) => [
          params.ts_code,
          date,
          codes.indexOf(params.ts_code),
          100 + i,
          11,
        ]);
      const data = { fields: fields.split(","), items };
      edit?.(api_name, params, data);
      return Response.json({ code: 0, data });
    },
    { preconnect: () => {} },
  );
  return { options: { fetch: fake, token: "fixture" }, calls };
}
test("derives the universe from SW2021 L1, uses open sessions and fences future rows", async () => {
  const { options, calls } = gateway();
  const r = await queryRotation(query, options);
  expect(r.days.map((d) => d.date)).toEqual(["2026-09-03", "2026-09-04", "2026-09-07"]);
  expect(r.sectors).toHaveLength(31);
  expect(calls.find((c) => c.api_name === "index_classify")?.params).toEqual({ src: "SW2021", level: "L1" });
  expect(calls.filter((c) => c.api_name === "sw_daily")).toHaveLength(31);
  expect(calls.filter((c) => c.api_name === "sw_daily").every((c) => c.params.end_date === "20260907")).toBe(
    true,
  );
  const text = rotationObservation(r);
  expect(text).toContain("连续3个交易日");
  expect(text).toContain("3.23%");
  expect(text).toContain("2026-09-04 当日前五等权后续1日");
});
test("rejects partial or conflicting calendars, universes, capped tables and duplicate sector observations", async () => {
  const variants: Edit[] = [
    (m, _, d) => {
      if (m === "index_classify") d.items.pop();
    },
    (m, _, d) => {
      if (m === "index_classify") d.items[2] = d.items[1]!;
    },
    (m, _, d) => {
      if (m === "index_classify") d.items[0]![2] = "L2";
    },
    (m, _, d) => {
      if (m === "trade_cal") d.items.pop();
    },
    (m, _, d) => {
      if (m === "trade_cal") d.items[0]![0] = "SZSE";
    },
    (m, _, d) => {
      if (m === "trade_cal") d.items[0]![2] = 9;
    },
    (m, _, d) => {
      if (m === "trade_cal") d.items[0]![1] = "20260931";
    },
    (m, _, d) => {
      if (m === "trade_cal") d.items[0]![1] = "invalid";
    },
    (m, _, d) => {
      if (m === "sw_daily") d.has_more = true;
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items.push(d.items[0]!);
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items[0]![0] = "wrong";
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items[0]![3] = -1;
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items = [];
    },
    (m, _, d) => {
      if (m === "trade_cal") for (const row of d.items) row[2] = 0;
    },
  ];
  for (const edit of variants) await expect(queryRotation(query, gateway(edit).options)).rejects.toThrow();
  await expect(
    queryRotation({ ...query, from: "2021-12-01", asOf: "2021-12-12" }, gateway().options),
  ).rejects.toThrow();
});
test("the published aggregate exposes a missing sector quote even when other sectors are complete", async () => {
  const { options } = gateway((m, p, d) => {
    if (m === "sw_daily" && p.ts_code === codes[0]) {
      d.items.shift();
      d.items[0]![3] = null;
      d.items[0]![4] = null;
    }
  });
  const r = await queryRotation(query, options);
  expect(r.days[0]!.rankedCount).toBe(30);
  expect(r.days[0]!.top).toEqual([]);
  expect(r.days[1]!.rankCorrelation).toBeNull();
  expect(r.days[1]!.close[0]).toBeNull();
});

test("recovers a truncated transport for one sector by querying disjoint halves of the original range", async () => {
  const { options } = gateway((method, params, data) => {
    if (method === "sw_daily")
      data.items = data.items.filter(
        (row) => String(row[1]) >= params.start_date! && String(row[1]) <= params.end_date!,
      );
  });
  const original = options.fetch;
  const ranges: string[][] = [];
  const wrapped: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { api_name, params } = JSON.parse(String(init?.body));
      if (api_name === "sw_daily" && params.ts_code === codes[0]) {
        ranges.push([params.start_date, params.end_date]);
        if (params.start_date === "20260903" && params.end_date === "20260907")
          throw new TypeError("transport");
      }
      return original(input, init);
    },
    { preconnect: () => {} },
  );
  const r = await queryRotation(query, { ...options, fetch: wrapped });
  expect(ranges).toEqual([
    ["20260903", "20260907"],
    ["20260903", "20260905"],
    ["20260906", "20260907"],
  ]);
  expect(r.days.every((d) => d.rankedCount === 31)).toBe(true);
});

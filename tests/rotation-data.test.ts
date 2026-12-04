import { expect, test } from "bun:test";
import { addDays } from "../src/contracts/dates";
import { queryRotation, rotationObservation } from "../src/data/ashares/rotation";

const query = { mode: "tushare" as const, from: "2026-09-03", asOf: "2026-09-07" };
const longQuery = { ...query, from: "2026-08-03", asOf: "2026-09-14" };
const codes = Array.from({ length: 31 }, (_, i) => `${801010 + i}.SI`);
const calendar = Array.from({ length: 43 }, (_, i) => {
  const date = addDays(longQuery.from, i);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return { date: date.replaceAll("-", ""), open: weekday > 0 && weekday < 6, close: 100 + i };
});
type Reply = { fields: string[]; items: unknown[][]; has_more?: boolean };
type Edit = (method: string, params: Record<string, string>, data: Reply) => void | Response;
function gateway(edit?: Edit) {
  const calls: { api_name: string; params: Record<string, string> }[] = [];
  const fake: typeof fetch = Object.assign(
    async (_input: unknown, init?: RequestInit) => {
      const { api_name, fields, params } = JSON.parse(String(init?.body));
      calls.push({ api_name, params });
      let items: unknown[][] = [];
      if (api_name === "index_classify") items = codes.map((code, i) => [code, `一级${i}`, "L1"]);
      if (api_name === "trade_cal")
        items = calendar
          .filter((d) => d.date >= params.start_date && d.date <= params.end_date)
          .map((d) => ["SSE", d.date, Number(d.open), "20260801"]);
      if (api_name === "sw_daily") {
        if (params.trade_date) {
          const day = calendar.find((d) => d.date === params.trade_date && d.open);
          if (!day) throw new Error("Requested a closed date");
          items = codes.map((code, i) => [code, day.date, i, day.close, 11]);
          items.push(["850111.SI", day.date, 99, 800, 12]); // A non-L1 sector with a higher return.
        } else {
          items = calendar
            .filter((d) => d.open && d.date >= params.start_date && d.date <= params.end_date)
            .map((d) => [params.ts_code, d.date, codes.indexOf(params.ts_code), d.close, 11]);
        }
      }
      const data = { fields: fields.split(","), items };
      return edit?.(api_name, params, data) ?? Response.json({ code: 0, data });
    },
    { preconnect: () => {} },
  );
  return { options: { fetch: fake, token: "fixture" }, calls };
}
test("reads one cross-section per open session and ranks only SW2021 level-one sectors", async () => {
  const { options, calls } = gateway();
  const r = await queryRotation(query, options);
  expect(r.days.map((d) => d.date)).toEqual(["2026-09-03", "2026-09-04", "2026-09-07"]);
  expect(r.sectors).toHaveLength(31);
  expect(calls.find((c) => c.api_name === "index_classify")?.params).toEqual({ src: "SW2021", level: "L1" });
  expect(calls.filter((c) => c.api_name === "sw_daily").map((c) => c.params)).toEqual([
    { trade_date: "20260903" },
    { trade_date: "20260904" },
    { trade_date: "20260907" },
  ]);
  expect(r.days[0]!.top.map((i) => r.sectors[i]!.code)).toEqual(codes.slice(-5).reverse());
  expect(r.days.every((day) => day.rankedCount === 31)).toBe(true);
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
      if (m === "sw_daily") {
        // A gateway can silently stop at its 4,000-row cap even when every L1 row is present.
        while (d.items.length < 4000)
          d.items.push([`${900000 + d.items.length}.SI`, d.items[0]![1], 1, 100, 11]);
      }
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items.push(d.items[0]!);
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items[0]![0] = "wrong";
    },
    (m, _, d) => {
      if (m === "sw_daily") d.items[0]![1] = "20260908";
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
test("recovers just the failed daily snapshot with an equivalent one-day range", async () => {
  const failedDate = "20260904";
  const { options, calls } = gateway((method, params, data) => {
    if (method !== "sw_daily") return;
    if (params.trade_date === failedDate) return Response.json({ code: 503 });
    if (params.start_date === failedDate && params.end_date === failedDate && !params.ts_code) {
      data.items = codes.map((code, i) => [code, failedDate, i, 100, 11]);
    }
  });
  const market = await queryRotation(query, options);
  expect(market.days.map((d) => d.rankedCount)).toEqual([31, 31, 31]);
  const priceCalls = calls.filter((call) => call.api_name === "sw_daily");
  expect(priceCalls.filter((c) => c.params.trade_date === failedDate)).toHaveLength(2);
  expect(priceCalls.filter((c) => c.params.start_date)).toEqual([
    { api_name: "sw_daily", params: { start_date: failedDate, end_date: failedDate } },
  ]);
});

test("identifies the failing rotation data input and retains the provider error kind", async () => {
  for (const [method, response, kind, reason] of [
    [
      "index_classify",
      Response.json({ code: 2002, msg: "private-gateway-text" }),
      "rejected",
      /行业目录.*index_classify.*权限/,
    ],
    ["trade_cal", new Response(null, { status: 429 }), "rate_limited", /交易日历.*trade_cal.*限流/],
    [
      "trade_cal",
      Response.json({ code: 503, msg: "private-detail" }),
      "unavailable",
      /trade_cal.*503.*暂时不可用/,
    ],
    ["sw_daily", Response.json({ code: 0, data: {} }), "unavailable", /2026-09-03.*sw_daily.*格式/],
  ] as const) {
    const { options } = gateway((api, params) => {
      if (api === method && (api !== "sw_daily" || params.trade_date === "20260903")) return response.clone();
    });
    await expect(queryRotation(query, options)).rejects.toMatchObject({
      kind,
      message: expect.stringMatching(reason),
    });
  }
  const { options } = gateway((method) => {
    if (method === "index_classify") return Response.json({ code: 982531, msg: "private-gateway-text" });
  });
  await expect(queryRotation(query, options)).rejects.toMatchObject({
    kind: "unavailable",
    message: expect.not.stringMatching(/982531|private-gateway-text/),
  });
});

test("distinguishes a directory timeout from a broken connection after retries", async () => {
  for (const [failure, reason] of [
    [new DOMException("private response text", "TimeoutError"), /index_classify.*超时/],
    [new TypeError("private response text"), /index_classify.*连接中断/],
  ] as const) {
    const { options } = gateway((api) => {
      if (api === "index_classify") throw failure;
    });
    await expect(queryRotation(query, options)).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringMatching(reason),
    });
  }
});

test("the rotation CLI and service logger expose safe actionable errors to the console", async () => {
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { api_name, fields } = await request.json();
      return api_name === "index_classify"
        ? Response.json({ code: 2002, msg: "private-provider-body" })
        : Response.json({
            code: 0,
            data: { fields: fields.split(","), items: [["SSE", "20260903", 1, "20260902"]] },
          });
    },
  });
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "scripts/tushare.ts",
        "--market",
        "rotation",
        "tushare",
        query.from,
        query.from,
      ],
      {
        env: {
          TUSHARE_BASE_URL: gateway.url.href,
          TUSHARE_TOKEN: "rotation-credential",
          RESEARCH_LOG_STDERR: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, out, diagnostics] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(out).error).toMatchObject({
      kind: "rejected",
      message: expect.stringMatching(/行业目录.*index_classify.*权限/),
    });
    expect(diagnostics).toContain("index_classify");
    expect(out + diagnostics).not.toMatch(/private-provider-body|rotation-credential/);
  } finally {
    gateway.stop(true);
  }
});

test("the published aggregate exposes a missing sector quote even when other sectors are complete", async () => {
  const { options } = gateway((m, p, d) => {
    if (m !== "sw_daily") return;
    if (p.trade_date === "20260903") d.items.shift();
    if (p.trade_date === "20260904") {
      d.items[0]![3] = null;
      d.items[0]![4] = null;
    }
  });
  const r = await queryRotation(query, options);
  expect(r.days[0]!.rankedCount).toBe(30);
  expect(r.days[0]!.pct[0]).toBeNull();
  expect(r.days[0]!.top).toEqual([]);
  expect(r.days[1]!.rankCorrelation).toBeNull();
  expect(r.days[1]!.close[0]).toBeNull();
});

test("uses at most 30 daily slices and switches to sector histories for a longer calendar", async () => {
  const { options, calls } = gateway();
  const r = await queryRotation({ ...longQuery, asOf: "2026-09-13" }, options);
  expect(r.days.length).toBe(30);
  expect(calls.filter((c) => c.api_name === "sw_daily").map((c) => c.params.trade_date)).toEqual(
    r.days.map((day) => day.date.replaceAll("-", "")),
  );
});

test("recovers a failed long-window sector history by querying disjoint halves after one transport retry", async () => {
  const { options, calls } = gateway();
  const original = options.fetch;
  const ranges: string[][] = [];
  const wrapped: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { api_name, params } = JSON.parse(String(init?.body));
      if (api_name === "sw_daily" && params.ts_code === codes[0]) {
        ranges.push([params.start_date, params.end_date]);
        if (params.start_date === "20260803" && params.end_date === "20260914")
          throw new TypeError("transport");
      }
      return original(input, init);
    },
    { preconnect: () => {} },
  );
  const r = await queryRotation(longQuery, { ...options, fetch: wrapped });
  expect(ranges).toEqual([
    ["20260803", "20260914"],
    ["20260803", "20260914"],
    ["20260803", "20260824"],
    ["20260825", "20260914"],
  ]);
  expect(new Set(calls.filter((c) => c.api_name === "sw_daily").map((c) => c.params.ts_code))).toEqual(
    new Set(codes),
  );
  expect(r.days).toHaveLength(31);
  expect(r.days.every((d) => d.rankedCount === 31)).toBe(true);
});

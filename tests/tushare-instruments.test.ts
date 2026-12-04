import assert from "node:assert/strict";
import { test } from "node:test";
import { loadInstruments } from "../src/data/ashares/instruments.js";

type Request = { api_name: string; params: Record<string, string | number>; fields: string };
type Page = { rows: Record<string, string | null>[]; more?: boolean };

test("invalid fields and inconsistent market, status or level never produce a selectable instrument", async () => {
  const current = stock("000001.SZ", "SZSE", "L");
  const ordinary = { ts_code: "000001.SH", name: "上证指数", market: "SSE" };
  const sector = { index_code: "801010.SI", industry_name: "行业", level: "L1", is_pub: "1" };
  for (const [kind, record] of [
    ["stock", { ...current, name: null }],
    ["stock", { ...current, name: "  " }],
    ["stock", { ...current, ts_code: "00001.SZ" }],
    ["stock", { ...current, exchange: "OTHER" }],
    ["stock", { ...current, exchange: "BSE" }],
    ["stock", { ...current, list_status: "P" }],
    ["index", { ...ordinary, ts_code: "000001.SI" }],
    ["index", { ...ordinary, market: "SW" }],
    ["industry", { ...sector, index_code: "801010.SH" }],
    ["industry", { ...sector, level: "L3" }],
    ["industry", { ...sector, is_pub: "unknown" }],
  ] as const) {
    const firstPage = [record];
    await assert.rejects(
      loadInstruments(
        kind,
        gateway(() => ({ rows: firstPage.splice(0) })),
      ),
      { kind: "unavailable" },
    );
  }
});

test("a transport failure retries the same page once; quota and credentials propagate immediately", async () => {
  for (const [fault, calls] of [
    ["transport", 2],
    ["rate_limited", 1],
    ["rejected", 1],
  ] as const) {
    let attempts = 0;
    const options = {
      token: "fixture",
      fetch: async () => {
        attempts++;
        if (fault === "transport") throw new TypeError("fixture transport failure");
        return Response.json({ code: fault === "rate_limited" ? 429 : 401 });
      },
    };
    await assert.rejects(loadInstruments("index", options), {
      kind: fault === "transport" ? "unavailable" : fault,
    });
    assert.equal(attempts, calls);
  }
});

test("equal display names across distinct pages advance; an empty page promising further rows fails", async () => {
  await assert.rejects(
    loadInstruments(
      "index",
      gateway(() => ({ rows: [], more: true })),
    ),
    { kind: "unavailable" },
  );
  const result = await loadInstruments(
    "index",
    gateway(({ params }) => {
      if (params.market !== "SSE") return { rows: [] };
      return {
        more: !params.offset,
        rows: [{ ts_code: params.offset ? "000002.SH" : "000001.SH", name: "同名", market: "SSE" }],
      };
    }),
  );
  assert.equal(result.items.length, 2);
});

function gateway(answer: (request: Request) => Page) {
  return {
    token: "fixture",
    fetch: async (_url: unknown, init?: RequestInit) => {
      const request: Request = JSON.parse(String(init?.body));
      const { rows, more } = answer(request);
      const fields = request.fields.split(",").reverse();
      return Response.json({
        code: 0,
        data: { fields, items: rows.map((row) => fields.map((field) => row[field])), has_more: more },
      });
    },
  };
}

const stock = (ts_code: string, exchange: string, list_status: string, curr_type = "CNY") => ({
  ts_code,
  name: ts_code,
  exchange,
  list_status,
  curr_type,
  cnspell: "AB",
});

test("stock master aligns fields, includes historical status and continues using the raw offset", async () => {
  const calls = new Set<string>();
  const current = stock("000001.SZ", "SZSE", "L");
  const result = await loadInstruments(
    "stock",
    gateway(({ api_name, params }) => {
      assert.equal(api_name, "stock_basic");
      calls.add(String(params.list_status));
      if (params.list_status === "D") return { rows: [stock("600001.SH", "SSE", "D")] };
      if (params.list_status !== "L") return { rows: [] };
      if (!params.offset) return { rows: [current, stock("900001.SH", "SSE", "L", "USD")], more: true };
      assert.equal(params.offset, 2);
      return { rows: [current, stock("600000.SH", "SSE", "L"), stock("920001.BJ", "BSE", "L")] };
    }),
  );
  assert.deepEqual(calls, new Set(["L", "D", "P", "G", "UN"]));
  assert.equal(result.source, "Tushare");
  assert.equal(result.items.length, 4);
  assert.deepEqual(
    result.items.find((row) => row.symbol === "600001.SH"),
    { symbol: "600001.SH", name: "600001.SH", market: "SSE", status: "D", pinyin: "AB" },
  );
  assert.equal(result.warnings?.length ?? 0, 0);
});

test("index master includes every market and reads a full page without a continuation flag", async () => {
  const codes = {
    SSE: "000001.SH",
    SZSE: "399001.SZ",
    BSE: "899050.BJ",
    CSI: "000012CNY030.CSI",
    CNI: "39926401.CNI",
  };
  const result = await loadInstruments(
    "index",
    gateway(({ api_name, params }) => {
      assert.equal(api_name, "index_basic");
      const market = params.market as keyof typeof codes;
      const size = Number(params.limit);
      if (market === "CSI" && !params.offset) {
        return {
          rows: Array.from({ length: size }, (_, i) => ({ ts_code: `H${i}.CSI`, name: "中证", market })),
        };
      }
      if (market === "CSI") assert.equal(params.offset, size);
      return { rows: market in codes ? [{ ts_code: codes[market], name: "指数", market }] : [] };
    }),
  );
  for (const code of Object.values(codes)) assert.ok(result.items.some((row) => row.symbol === code));
});

test("industry master joins current SW2021 levels and publication flags with other SW index codes", async () => {
  const codes = { L1: "801010.SI", L2: "801016.SI", L3: "850111.SI" };
  const result = await loadInstruments(
    "industry",
    gateway(({ api_name, params }) => {
      if (api_name === "index_basic") {
        assert.equal(params.market, "SW");
        return {
          rows: [
            { ts_code: "801010.SI", name: "旧名", market: "SW", category: "行业指数" },
            { ts_code: "801001.SI", name: "申万50", market: "SW", category: "规模指数" },
          ],
        };
      }
      assert.equal(api_name, "index_classify");
      assert.equal(params.src, "SW2021");
      const level = params.level as keyof typeof codes;
      return {
        rows: [
          { index_code: codes[level], industry_name: "行业", level, is_pub: "1" },
          ...(level === "L3"
            ? [{ index_code: "850112.SI", industry_name: "粮食种植", level, is_pub: "0" }]
            : []),
        ],
      };
    }),
  );
  assert.deepEqual(
    result.items.filter((item) => item.published).map((item) => [item.symbol, item.market, item.level]),
    Object.entries(codes).map(([level, code]) => [code, "SW", level]),
  );
  assert.deepEqual(
    result.items.find((item) => item.symbol === "801010.SI"),
    { symbol: "801010.SI", name: "行业", market: "SW", level: "L1", published: true, category: "行业指数" },
  );
  assert.equal(result.items.find((item) => item.symbol === "850112.SI")?.published, false);
  assert.equal(result.items.find((item) => item.symbol === "801001.SI")?.category, "规模指数");
});

test("stalled pagination, invalid codes and completely empty directories fail; missing markets are named", async () => {
  await assert.rejects(
    loadInstruments(
      "stock",
      gateway(() => ({ rows: [stock("000001.SZ", "SZSE", "L")], more: true })),
    ),
    { kind: "unavailable" },
  );
  await assert.rejects(
    loadInstruments(
      "index",
      gateway(() => ({ rows: [] })),
    ),
    { kind: "no_data" },
  );
  await assert.rejects(
    loadInstruments(
      "index",
      gateway(({ params }) => ({
        rows: [{ ts_code: "", name: "无代码", market: String(params.market) }],
      })),
    ),
    { kind: "unavailable" },
  );
  const partial = await loadInstruments(
    "index",
    gateway(({ params }) => ({
      rows: params.market === "SSE" ? [{ ts_code: "000001.SH", name: "上证指数", market: "SSE" }] : [],
    })),
  );
  assert.match(partial.warnings?.join() ?? "", /SZSE/);
});

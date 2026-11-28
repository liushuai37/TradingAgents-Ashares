import assert from "node:assert/strict";
import { test } from "node:test";
import { aShareProviders } from "../src/data/ashares/provider.js";
import { requestTushareTable } from "../src/data/ashares/tushare.js";
import { route } from "../src/data/router.js";

const symbol = "600519.SH";
const asOf = "2026-11-18";
const window = { from: "2026-11-16", to: "2026-11-20" };

test("a transient Tushare read retries the identical query once with a fresh deadline", async () => {
  const table = { fields: ["index_code"], items: [["801010.SI"]] };
  for (const error of [new TypeError("socket closed"), new DOMException("deadline", "TimeoutError")]) {
    const bodies: string[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const result = await requestTushareTable("index_classify", { level: "L1", src: "SW2021" }, table.fields, {
      token: "fixture",
      fetch: async (_, init) => {
        signals.push(init?.signal);
        bodies.push(String(init?.body));
        if (signals.length === 1) throw error;
        return Response.json({ code: 0, data: table });
      },
    });
    assert.deepEqual(result, table);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    assert.notEqual(signals[0], signals[1]);
  }
});

test("malformed Tushare JSON and caller cancellation do not trigger a retry", async () => {
  let calls = 0;
  const options = {
    token: "fixture",
    fetch: async () => {
      calls++;
      return new Response("<html>gateway</html>");
    },
  };
  await assert.rejects(requestTushareTable("index_classify", {}, ["level"], options), {
    kind: "unavailable",
    details: { source: "Tushare", code: "malformed_response" },
  });
  assert.equal(calls, 1);
  const stop = new AbortController();
  const caught = new Error("cancelled");
  await assert.rejects(
    requestTushareTable(
      "index_classify",
      {},
      ["level"],
      {
        ...options,
        fetch: async () => {
          calls++;
          stop.abort(caught);
          throw new TypeError("socket");
        },
      },
      stop.signal,
    ),
    (e) => e === caught,
  );
  assert.equal(calls, 2);
});

test("offline history and closing quotes share the research cutoff and have no network dependency", async () => {
  const providers = aShareProviders("offline", asOf, {
    fetch: async () => assert.fail("offline network call"),
  });
  assert.deepEqual(Object.keys(providers), ["ashares"]);
  const { priceHistory, quotes } = route(providers).capabilities;
  const answer = await priceHistory.daily("security:XSHG:600519", window);
  assert.match(answer.source, /synthetic/i);
  assert.deepEqual(
    answer.data.bars.map((bar) => bar.date),
    ["2026-11-16", "2026-11-17", asOf],
  );
  assert.equal((await quotes.quote(symbol)).data.price, 100);
  await assert.rejects(priceHistory.daily("000001.SZ", window), { kind: "no_data" });
  await assert.rejects(priceHistory.daily("AAPL", window), { kind: "unsupported" });
  await assert.rejects(priceHistory.daily(symbol, { from: "2026-11-19", to: window.to }), {
    kind: "no_data",
  });
});

test("Tushare POST uses ts_code and bounded dates; rows are mapped by field, in shares and CNY", async () => {
  const calls: string[] = [];
  const { priceHistory } = route(
    aShareProviders("tushare", asOf, {
      token: "test-only",
      fetch: async (url, init) => {
        calls.push(String(url));
        assert.equal(init?.method, "POST");
        const request = JSON.parse(String(init?.body));
        assert.deepEqual(request.params, { ts_code: symbol, start_date: "20261116", end_date: "20261118" });
        assert.equal(request.api_name, "daily");
        assert.equal(request.token, "test-only");
        return Response.json({
          code: 0,
          data: {
            fields: ["vol", "trade_date", "ts_code", "close", "low", "open", "high"],
            items: [
              [3, "20261119", symbol, 90, 85, 87, 91],
              [12.34, "20261118", symbol, 40, 39, 39.5, 41],
              [null, "20261116", symbol, 39, 36, 38, 41],
            ],
          },
        });
      },
      baseUrl: "https://api.tushare.pro",
    }),
  ).capabilities;
  const answer = await priceHistory.daily(symbol.toLowerCase(), window);
  assert.deepEqual(calls, ["https://api.tushare.pro"]);
  assert.equal(answer.source, "Tushare");
  assert.deepEqual(answer.after, []);
  assert.equal(answer.data.price_basis, "unadjusted");
  assert.equal(answer.data.instrument?.currency, "CNY");
  assert.deepEqual(
    answer.data.bars.map(({ date, close, volume }) => [date, close, volume]),
    [
      ["2026-11-16", 39, null],
      [asOf, 40, 1234],
    ],
  );
});

test("single-day requests send trade_date to the configured SDK URL and forbid redirects", async () => {
  const endpoint = "https://gateway.example/tushare/sdk";
  const stock = "000001.SZ";
  const date = "2026-09-30";
  const { priceHistory } = route(
    aShareProviders("tushare", date, {
      token: "test-only",
      baseUrl: endpoint,
      fetch: async (url, init) => {
        assert.equal(String(url), endpoint);
        assert.equal(init?.redirect, "error");
        assert.equal(init?.method, "POST");
        const request = JSON.parse(String(init?.body));
        assert.deepEqual(request.params, { ts_code: stock, trade_date: "20260930" });
        return Response.json({
          code: 0,
          data: { fields: request.fields.split(","), items: [[stock, "20260930", 10, 11, 9, 10, 2]] },
        });
      },
    }),
  ).capabilities;
  const result = await priceHistory.daily(stock, { from: date, to: date });
  assert.deepEqual(
    result.data.bars.map(({ date, volume }) => [date, volume]),
    [[date, 200]],
  );
});

test("Tushare failures and empty results retain their meaning, without a fallback or echoed token", async () => {
  for (const [reply, kind] of [
    [{ code: 2002, msg: "denied: secret-test" }, "rejected"],
    [{ code: 401, msg: "invalid: secret-test" }, "rejected"],
    [{ code: 403, msg: "forbidden: secret-test" }, "rejected"],
    [{ code: 429, msg: "slow down: secret-test" }, "rate_limited"],
    [
      {
        code: 0,
        data: { fields: ["ts_code", "trade_date", "open", "high", "low", "close", "vol"], items: [] },
      },
      "no_data",
    ],
    [{ code: 0, data: { fields: ["trade_date"], items: [[]] } }, "unavailable"],
  ] as const) {
    let count = 0;
    const { priceHistory } = route(
      aShareProviders("tushare", asOf, {
        token: "secret-test",
        fetch: async () => {
          count++;
          return Response.json(reply);
        },
      }),
    ).capabilities;
    await assert.rejects(priceHistory.daily(symbol, window), (err: Error & { kind: string }) => {
      assert.equal(err.kind, kind);
      assert.doesNotMatch(err.message, /secret-test/);
      return true;
    });
    assert.equal(count, 1);
  }
  assert.throws(() => aShareProviders("tushare", asOf, { token: "" }), { kind: "not_configured" });
});

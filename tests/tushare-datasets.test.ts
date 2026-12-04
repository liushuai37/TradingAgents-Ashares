import assert from "node:assert/strict";
import { test } from "node:test";
import { queryTushareDataset } from "../src/data/ashares/datasets.js";

const query = { dataset: "adj_factor", symbol: "000001.SZ", asOf: "2026-09-30" };
const testOptions = { token: "fixture", baseUrl: "https://gateway.invalid/tushare/sdk" };

test("a transient gateway 503 can recover with the same read; credentials and quotas are never retried", async () => {
  for (const [first, requests] of [
    [503, 2],
    [401, 1],
    [429, 1],
  ] as const) {
    let calls = 0;
    const run = queryTushareDataset(query, {
      ...testOptions,
      fetch: async () => {
        calls++;
        return Response.json(calls === 1 ? { code: first } : { code: 0, data: { fields: [], items: [] } });
      },
    });
    if (first === 503) assert.deepEqual((await run).rows, []);
    else await assert.rejects(run, { kind: first === 401 ? "rejected" : "rate_limited" });
    assert.equal(calls, requests);
  }
});

test("a table aligns named columns before filtering the stock and cutoff, sorting and limiting", async () => {
  const result = await queryTushareDataset(
    { ...query, limit: 1 },
    {
      ...testOptions,
      fetch: async () =>
        Response.json({
          code: 0,
          data: {
            fields: ["adj_factor", "trade_date", "ts_code"],
            items: [
              [5, "20260928", "000001.SZ"],
              [8, "20261001", "000001.SZ"],
              [3, "20260930", "000002.SZ"],
              [null, "20260930", "000001.SZ"],
            ],
          },
        }),
    },
  );
  assert.deepEqual(result.rows, [["000001.SZ", "20260930", null]]);
  assert.equal(result.matched, 2);
  assert.equal(result.truncated, true);
});

test("explicit gateway continuation uses offsets; an ignored offset marks partial coverage", async () => {
  const offsets = [];
  const fetchPage: typeof globalThis.fetch = async (_url, init) => {
    const { params } = JSON.parse(String(init?.body));
    offsets.push(params.offset);
    const day = params.offset ? "20260929" : "20260930";
    return Response.json({
      code: 0,
      data: {
        fields: ["ts_code", "trade_date", "adj_factor"],
        items: [["000001.SZ", day, 2]],
        has_more: true,
      },
    });
  };
  const result = await queryTushareDataset(query, { ...testOptions, fetch: fetchPage });
  assert.deepEqual(offsets, [undefined, 1, 2]);
  assert.equal(result.matched, 2);
  assert.equal(result.truncated, true);
});

test("bad limits and unknown methods stop before any request; malformed tables differ from empty answers", async () => {
  const noNetwork = { ...testOptions, fetch: async () => assert.fail("unexpected request") };
  await assert.rejects(queryTushareDataset({ ...query, limit: 201 }, noNetwork), { kind: "invalid" });
  await assert.rejects(queryTushareDataset({ ...query, dataset: "constructor" }, noNetwork), {
    kind: "invalid",
  });
  const table = (fields: string[], items: unknown[][]) => async () =>
    Response.json({ code: 0, data: { fields, items } });
  await assert.rejects(
    queryTushareDataset(query, { ...testOptions, fetch: table(["ts_code"], [["000001.SZ"]]) }),
    { kind: "unavailable" },
  );
  const empty = await queryTushareDataset(query, { ...testOptions, fetch: table([], []) });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.truncated, false);
});

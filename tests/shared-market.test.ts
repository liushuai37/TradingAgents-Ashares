import assert from "node:assert/strict";
import { test } from "node:test";
import { sharedDaily } from "../src/data/ashares/shared-market.js";

const symbol = "601398.SH";
const origin = "http://127.0.0.1:8091";
const dataVersion = "a96afc76-5b1f-45a1-9614-d2d1139c4ff7:17";
const coverage = { status: "complete", pendingStockDays: 0 };
const row = (tradeDate: string) => ({
  symbol,
  tradeDate,
  adjFactor: "2.60",
  bar: { open: "8.00", high: "9.10", low: "7.90", close: "9.10", volumeShares: "2582539562" },
});

test("shared daily client pins the version when following a cursor and reads shares directly", async () => {
  const calls: URL[] = [];
  const fake = (async (input: URL) => {
    calls.push(new URL(input));
    return Response.json({
      dataVersion,
      coverage,
      nextCursor: calls.length === 1 ? "page2" : null,
      rows: [row(calls.length === 1 ? "2026-12-01" : "2026-12-02")],
    });
  }) as typeof fetch;
  const version = {};
  const result = await sharedDaily(
    origin,
    symbol,
    "2026-12-01",
    "2026-12-02",
    version,
    true,
    undefined,
    fake,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.searchParams.get("cursor"), "page2");
  assert.equal(calls[1]?.searchParams.get("dataVersion"), dataVersion);
  assert.deepEqual(version, { value: dataVersion });
  assert.equal(result.bars[0]?.volume, 2582539562);
  assert.equal(result.bars[1]?.adj_factor, 2.6);
  assert.equal(result.coverage.complete, true);
});

test("shared daily client rejects a changed version between requests", async () => {
  const fake = (async () =>
    Response.json({ dataVersion, coverage, nextCursor: null, rows: [] })) as typeof fetch;
  await assert.rejects(
    sharedDaily(
      origin,
      symbol,
      "2026-12-01",
      "2026-12-02",
      { value: dataVersion + "1" },
      false,
      undefined,
      fake,
    ),
    /Invalid market service page/,
  );
});

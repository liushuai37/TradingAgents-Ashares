import assert from "node:assert/strict";
import { test } from "node:test";
import { auditPriceSeries } from "../src/extensions/audit-price-series.js";
import { EvidenceStore } from "../src/tools/evidence-store.js";

const symbol = "600519.SH",
  cutoff = "2026-11-20";
async function verify(closes: (number | null)[], dates: string[]) {
  const store = new EvidenceStore(),
    signal = new AbortController().signal;
  const scope = (step: number) => store.scope("t1", "main", step, signal);
  const common = {
    call: "id",
    args: {},
    label: "test",
    preview: "",
    inputs: [],
    provenance: { source: "fixture" },
  };
  const method = scope(1).publish({
    ...common,
    tool: "mcp_price_method",
    payload: { methodId: "price-evidence-review", version: "1.0.0" },
  });
  const data = {
    symbol,
    instrument: symbol,
    quoted_as: "price",
    interval: "daily",
    from: dates[0],
    through: dates.at(-1),
    dates,
    closes,
    currency: "CNY",
    price_basis: "unadjusted",
    complete: null,
    notes: [],
    opens: closes,
    highs: closes,
    lows: closes,
    volumes: closes,
    states: dates.map(() => null),
  };
  const price = scope(2).publish({ ...common, tool: "price_history", payload: data });
  assert.ok(method && price);
  return (
    await auditPriceSeries(symbol, cutoff).run(
      { evidenceId: price.id, methodEvidenceId: method.id },
      { signal, evidence: scope(3) },
    )
  ).payload;
}
test("single price and a zero baseline have no reportable interval change", async () => {
  for (const [closes, dates] of [
    [[5], ["2026-11-20"]],
    [
      [0, 2],
      ["2026-11-19", "2026-11-20"],
    ],
  ] as const) {
    const r = await verify([...closes], [...dates]);
    assert.equal(r.changePct, null);
  }
});
test("missing endpoints stay missing and interval uses actual valid dates", async () => {
  const r = await verify([null, 10, 12, null], ["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20"]);
  assert.equal(r.changePct, 20);
  assert.equal(r.missingCloses, 2);
  assert.equal(r.first?.date, "2026-11-18");
  assert.equal(r.last?.date, "2026-11-19");
  const onlyMissing = await verify([null], ["2026-11-20"]);
  assert.equal(onlyMissing.last, null);
});
test("future, duplicated or invalid price dates reject the evidence", async () => {
  for (const dates of [["2026-11-21"], ["2026-11-20", "2026-11-20"], ["2026-11-00"]])
    await assert.rejects(
      () =>
        verify(
          dates.map(() => 1),
          dates,
        ),
      /复核条件/,
    );
});

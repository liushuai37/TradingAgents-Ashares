import assert from "node:assert/strict";
import { test } from "node:test";
import { auditPriceSeries, describeAudit } from "../src/extensions/audit-price-series.js";
import { EvidenceStore } from "../src/tools/evidence-store.js";

const symbol = "600519.SH",
  cutoff = "2026-11-20";
function records(closes: (number | null)[], dates: string[], ticker = symbol) {
  const store = new EvidenceStore(),
    signal = new AbortController().signal;
  const scope = (step: number, run = "main") => store.scope("t1", run, step, signal);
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
    symbol: ticker,
    instrument: symbol,
    quoted_as: "price",
    interval: "daily",
    from: dates[0] ?? null,
    through: dates.at(-1) ?? null,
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
  return { refs: { evidenceId: price.id, methodEvidenceId: method.id }, scope, signal };
}

async function verify(closes: (number | null)[], dates: string[]) {
  const { refs, scope, signal } = records(closes, dates);
  return (await auditPriceSeries(symbol, cutoff).run(refs, { signal, evidence: scope(3) })).payload;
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

test("audit references must identify the correct tools in an earlier step of the same run", async () => {
  const { refs, scope, signal } = records([10], [cutoff]);
  const tool = auditPriceSeries(symbol, cutoff);
  for (const context of [{ signal }, { signal, evidence: scope(2) }, { signal, evidence: scope(3, "other") }])
    await assert.rejects(() => tool.run(refs, context), /证据编号/);
  for (const evidenceId of ["e85", refs.methodEvidenceId])
    await assert.rejects(() => tool.run({ ...refs, evidenceId }, { signal, evidence: scope(3) }), /证据编号/);
  await assert.rejects(
    () => auditPriceSeries("000001.SZ", cutoff).run(refs, { signal, evidence: scope(3) }),
    /复核条件/,
  );
  await assert.rejects(() => verify([10], ["2026-11-19", cutoff]), /复核条件/);
  await assert.rejects(() => verify([], []), /复核条件/);
});

test("zero closes, last observation date and unknown coverage are faithfully reported", async () => {
  const { refs, scope, signal } = records([10, 5, 0], ["2026-11-18", "2026-11-19", cutoff]);
  const tool = auditPriceSeries(symbol, cutoff);
  assert.equal(tool.parallelSafe, true);
  const { payload, provenance, summary } = await tool.run(refs, { signal, evidence: scope(3) });
  assert.equal(payload.missingCloses, 0);
  assert.equal(payload.changePct, -100);
  assert.equal(provenance.as_of, cutoff);
  assert.match(summary ?? "", /区间变动 -100.00%/);
  assert.match(summary ?? "", /交易日覆盖未经确认/);
  assert.match(
    describeAudit({ ...payload, complete: false, currency: null, priceBasis: null }),
    /计价 未知，价格口径 未知，交易日覆盖不完整/,
  );
  assert.match(describeAudit({ ...payload, complete: true }), /交易日覆盖完整/);
  assert.match(describeAudit({ ...payload, last: null }), /没有有效收盘价/);
  assert.match(describeAudit({ ...payload, currency: " ", priceBasis: "" }), /计价 未知，价格口径 未知/);
  assert.equal(tool.label?.(refs), `${symbol} 日线证据复核`);
  assert.match(tool.render?.(payload, { room: 1000 }).join(" ") ?? "", /原始行情证据 e2.*方法证据 e1/);
});

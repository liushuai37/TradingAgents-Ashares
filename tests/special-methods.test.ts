import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/contracts/dates.js";
import { analyzeChan, analyzeDragon, METHOD_RESULT } from "../src/methods/index.js";

test("an unverified prior session cannot extend the first count inside the known calendar", () => {
  const r = analyzeDragon({
    ...base,
    bars: prices([10, 11, 12]),
    tradingDays: [at(1), at(2)],
    disclosures: [row(0, "A"), row(1, "A"), row(2, "A")],
    seats: [],
  });
  assert.deepEqual(
    r.details.events.map((e) => e.streak),
    [null, 1, 2],
  );
});

test("containment preserves the source high and delays visibility until the right bar is sealed", () => {
  const pairs = [
    [10, 8],
    [9, 8.5],
    [12, 10],
    [13, 9],
    [12.5, 11],
    [11, 9],
    [10, 9.5],
    [12, 11],
  ];
  const bars = pairs.map(([high, low], i) => ({ date: at(i), high: high!, low: low!, close: null }));
  const current = analyzeChan({ ...base, bars, asOf: at(7) });
  assert.deepEqual(
    current.overlays.map((x) => [x.label, x.points, x.confirmedAt]),
    [["顶分型", [{ date: at(3), price: 13 }], at(7)]],
  );
  assert.deepEqual(analyzeChan({ ...base, bars, asOf: at(6) }).overlays, []);
  const gap = bars.map((b, i) => (i === 5 ? { ...b, high: null } : b));
  assert.deepEqual(analyzeChan({ ...base, bars: gap }).overlays, []);
});

test("historical projection rejects a later confirmation and dangling evidence links", () => {
  const data = analyzeChan({ ...base, bars: prices(seq) });
  assert.equal(METHOD_RESULT.safeParse({ ...data, asOf: first }).success, false);
  assert.equal(METHOD_RESULT.safeParse({ ...data, evidenceIds: ["other"] }).success, false);
});

function waves(extremes: number[]) {
  const values = [extremes[0]!];
  for (const level of extremes.slice(1)) {
    const start = values.at(-1)!;
    for (let t = 1; t <= 4; t++) values.push(start + ((level - start) * t) / 4);
  }
  return values.map((close, i) => ({ date: at(i), high: close + 0.1, low: close - 0.1, close }));
}
test("counter-stroke, momentum divergence and third-point retest publish at confirmation only", () => {
  const compute = (values: number[]) => analyzeChan({ ...base, bars: waves(values) });
  const up = compute([12, 8, 16, 10, 20, 9, 17, 12, 18, 11]);
  assert.ok(up.overlays.some((o) => o.label.includes("上行线段")));
  assert.ok(up.signals.some((s) => s.label.includes("背驰") && s.direction === "bearish"));
  const falling = [80, 70, 79, 74, 78, 70, 72, 68, 72, 66, 72];
  const sold = compute(falling).signals.find((s) => s.label === "三卖候选");
  const bought = compute(falling.map((p) => 140 - p)).signals.find((s) => s.label === "三买候选");
  assert.equal(sold?.direction, "bearish");
  assert.equal(bought?.direction, "bullish");
  assert.equal(sold?.date, at(24));
  assert.equal(sold?.confirmedAt, at(30));
  assert.equal(sold?.confirmedAt, bought?.confirmedAt);
});
test("conflicting sources, equal seat maxima and missing exact session prices remain explicit", () => {
  const rowA = row(1, "A");
  const input = {
    ...base,
    bars: prices([10, 15, 16]).filter((b) => b.date !== at(2)),
    disclosures: [rowA, { ...rowA, net_amount: -10 }],
    seats: [seat("甲", "0", 40, 10), seat("乙", "0", 40, 20)],
    tradingDays: [at(0), at(1), at(2)],
  };
  const result = analyzeDragon(input);
  assert.equal(result.signals[0]?.direction, "neutral");
  const day = result.details.events[0]!;
  assert.equal(day.reasons[0]?.net, null);
  assert.equal(day.reasons[0]?.buyLeader, null);
  assert.equal(day.reasons[0]?.seatBuyPct, 50);
  const partial = analyzeDragon({ ...input, missingSeatDays: [at(1)] });
  assert.equal(partial.details.events[0]?.reasons[0]?.seatBuyPct, null);
  assert.equal(partial.details.seatsKnown, false);
  assert.deepEqual(partial.details.missingSeatDays, [at(1)]);
  assert.deepEqual(day.followUp[0], { horizon: 1, date: at(2), changePct: null });
  assert.throws(() => analyzeDragon({ ...input, tradingDays: [at(1), at(0)] }), /交易日历/);
  assert.throws(
    () => analyzeDragon({ ...input, disclosures: [{ ...rowA, available_date: at(0) }] }),
    /披露时间/,
  );
});

const first = "2025-01-02";
const at = (n: number) => addDays(first, n);
const symbol = "000001.SZ";
const base = { symbol, asOf: at(80), priceBasis: "unadjusted", evidenceIds: ["e1"] };
const prices = (values: number[]) =>
  values.map((close, i) => ({ date: at(i), high: close + 1, low: close - 1, close }));
const seq = [
  20, 18, 16, 14, 12, 14, 16, 18, 20, 22, 20, 18, 16, 14, 12, 14, 16, 18, 20, 24, 22, 20, 18, 16, 14, 16, 18,
  20, 22, 26, 24, 22, 20, 18, 16, 18, 20, 22, 24, 28, 26, 24, 22, 20, 18, 20, 22, 24, 26, 30, 28, 26, 24, 22,
  20, 22, 24, 26, 28, 32, 30, 28, 26, 24, 22, 24, 26, 28, 30, 34, 32,
];
test("Chan structures are immutable after confirmation and can be reproduced at every earlier cutoff", () => {
  const bars = prices(seq);
  const full = analyzeChan({ ...base, bars });
  assert.ok(METHOD_RESULT.safeParse(full).success);
  assert.ok(full.overlays.some((x) => x.kind === "zone"));
  assert.ok(full.overlays.some((x) => x.label.includes("笔")));
  for (const cutoff of bars.map((x) => x.date)) {
    const earlier = analyzeChan({ ...base, bars, asOf: cutoff });
    assert.deepEqual(
      earlier.overlays,
      full.overlays.filter((x) => x.confirmedAt <= cutoff),
    );
    assert.deepEqual(
      earlier.signals,
      full.signals.filter((x) => x.confirmedAt <= cutoff),
    );
  }
});
test("missing high or low breaks Chan structures and invalid ordered prices are rejected", () => {
  const bars = prices(seq.slice(0, 10));
  bars[5]!.high = 0;
  assert.throws(() => analyzeChan({ ...base, bars }), /日线/);
  assert.throws(() => analyzeChan({ ...base, bars: prices(seq).reverse() }), /日期/);
  const unknown = analyzeChan({ ...base, bars: [{ ...prices([10])[0]!, high: null }] });
  assert.equal(unknown.overlays.length, 0);
});
const row = (i: number, reason: string) => ({
  ts_code: symbol,
  trade_date: at(i).replaceAll("-", ""),
  reason,
  l_buy: 100,
  l_sell: 90,
  net_amount: 10,
});
const seat = (name: string, side: string, buy: number, sell: number) => ({
  ...row(1, "A"),
  exalter: name,
  side,
  buy,
  sell,
});
test("Dragon disclosure reasons stay separate and known follow-up uses bars up to the cutoff", () => {
  const ds = [row(1, "A"), row(1, "B"), row(2, "A"), { ...row(3, "A"), ts_code: "OTHER.SZ" }, row(4, "A")];
  const seats = [
    seat("甲", "0", 60, 10),
    seat("乙", "0", 40, 30),
    seat("甲", "1", 60, 10),
    seat("乙", "1", 40, 30),
  ];
  const input = {
    ...base,
    bars: prices([10, 20, 30, 40, 50, 60, 70]),
    disclosures: ds,
    seats,
    tradingDays: [0, 1, 2, 3, 4, 5, 6].map(at),
  };
  const early = analyzeDragon({ ...input, asOf: at(1) });
  const latest = analyzeDragon({ ...input, asOf: at(6) });
  assert.ok(METHOD_RESULT.safeParse(latest).success);
  const day = latest.details.events[0]!;
  assert.equal(latest.details.events.length, 3);
  assert.equal(day.reasons.length, 2);
  const reason = day.reasons.find((r) => r.reason === "A")!;
  assert.equal(reason.seatBuyPct, 60);
  assert.equal(reason.seatSellPct, 75);
  assert.equal(early.details.events[0]!.followUp[0]!.changePct, null);
  assert.equal(day.followUp[0]!.changePct, 50);
  assert.equal(latest.details.events[1]!.streak, 2);
  assert.equal(latest.details.events[2]!.streak, 1);
  assert.deepEqual(
    early.signals,
    latest.signals.filter((x) => x.confirmedAt <= at(1)),
  );
});
test("missing provider rows, delayed disclosure, absent close and zero denominator remain distinguishable", () => {
  const bars = prices([5, 8, 9]);
  const none = analyzeDragon({ ...base, bars, disclosures: null, seats: null });
  assert.match(none.summary, /未知/);
  const empty = analyzeDragon({ ...base, bars, disclosures: [], seats: [] });
  assert.match(empty.summary, /未见/);
  const delayed = { ...row(1, "A"), available_date: at(2) };
  const early = analyzeDragon({ ...base, asOf: at(1), bars, disclosures: [delayed], seats: null });
  assert.equal(early.signals.length, 0);
  const late = analyzeDragon({
    ...base,
    asOf: at(2),
    bars,
    disclosures: [delayed],
    seats: [seat("甲", "0", 0, 0)],
  });
  assert.equal(late.signals[0]!.confirmedAt, at(2));
  assert.equal(late.details.events[0]!.reasons[0]!.seatBuyPct, null);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/contracts/dates.js";
import { analyzeDragon, METHOD_RESULT } from "../src/methods/index.js";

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
test("indistinguishable seat rows leave their side unknown and an unassigned side affects both", () => {
  const identical = seat("机构专用", "0", 60, 10);
  const input = {
    ...base,
    bars: [],
    tradingDays: [at(1)],
    disclosures: [row(1, "A")],
    seats: [identical, { ...identical, buy: "60.00" }, seat("甲", "0", 30, 10), seat("乙", "1", 30, 20)],
  };
  const detail = analyzeDragon(input).details.events[0]?.reasons[0];
  assert.ok(detail);
  assert.equal(detail.seatBuyPct, null);
  assert.equal(detail.buyLeader, null);
  assert.equal(detail.seatSellPct, 100);
  assert.equal(detail.sellLeader, "乙");
  const unknownSide = analyzeDragon({
    ...input,
    seats: [identical, seat("乙", "1", 10, 30), seat("丙", "", 30, 40)],
  });
  assert.equal(unknownSide.details.events[0]?.reasons[0]?.seatBuyPct, null);
  assert.equal(unknownSide.details.events[0]?.reasons[0]?.seatSellPct, null);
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

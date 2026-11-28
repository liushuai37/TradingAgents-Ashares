import { test } from "bun:test";
import assert from "node:assert/strict";
import { queryMarket } from "../src/data/ashares/market.js";
import { type BoardTape, boardDays, marketResult } from "../src/methods/market-observations.js";

test("board studies use disclosed flags and turnover rather than treating every limit touch as a fill", async () => {
  const q = { mode: "offline" as const, from: "2026-11-16", asOf: "2026-11-20" };
  const market = await queryMarket("breadth", q);
  assert.equal(market.kind, "breadth");
  if (market.kind !== "breadth") throw Error();
  const events: BoardTape["events"] = (
    [
      ["2026-11-16", "U", 0, 1],
      ["2026-11-17", "U", 2, 2],
      ["2026-11-18", "Z", 2, null],
      ["2026-11-19", "D", null, null],
    ] as const
  ).map(([date, type, opened, streak]) => ({
    date,
    type,
    opened,
    streak,
    close: 20,
    firstTime: null,
    lastTime: null,
  }));
  const tape: BoardTape = {
    from: q.from,
    asOf: q.asOf,
    symbol: "600519.SH",
    source: "test",
    truncated: false,
    events,
  };
  const days = boardDays(market, tape);
  assert.deepEqual(
    days.map((d) => d.label),
    ["首板", "开板后回封", "炸板", "跌停", "未检出披露"],
  );
  const result = marketResult("limit-sentiment", tape.symbol, q.asOf, days, ["e1"], "日终", "次日复查");
  assert.equal(result.signals.length, 4);
  assert.ok(result.signals.every((s) => s.confirmedAt === s.date));
  assert.throws(
    () => marketResult("limit-sentiment", tape.symbol, q.from, days, ["e1"], "日终", "次日复查"),
    /截止日/,
  );
});

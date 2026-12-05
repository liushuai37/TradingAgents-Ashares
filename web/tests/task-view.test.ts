import { expect, test } from "bun:test";
import type { EventEnvelope } from "../../src/contracts/events";
import { datasetHref, overviewFacts, workspacePage } from "../src/task-data";

test("market and service monitoring have separate routes independent of research tasks", () => {
  for (const view of ["monitor", "service-metrics"]) {
    expect(workspacePage(view, true)).toBe(view);
    expect(workspacePage(view, false)).toBe(view);
  }
});

test("data navigation works on an empty desk and preserves a saved query's date range", () => {
  expect(workspacePage("data", true)).toBe("data");
  expect(workspacePage("history", true)).toBe("history");
  expect(workspacePage(null, true)).toBe("new");
  expect(workspacePage("report", false)).toBe("task");
  const hash = datasetHref({
    dataset: "income",
    symbol: "000001.SZ",
    from: "2025-09-30",
    asOf: "2026-09-30",
    limit: 10,
  });
  expect(Object.fromEntries(new URLSearchParams(hash.slice(1)))).toEqual({
    view: "data",
    dataset: "income",
    symbol: "000001.SZ",
    from: "2025-09-30",
    asOf: "2026-09-30",
    limit: "10",
  });
  expect(datasetHref({ dataset: "trade_cal" })).toBe("#view=data&dataset=trade_cal");
  const snapshot = { dataset: "daily_basic", symbol: "000001.SZ", rows: [[11.57]], source: "Tushare" };
  expect(datasetHref(snapshot)).toBe("#view=data&dataset=daily_basic&symbol=000001.SZ");
});

test("the overview counts calls across parallel runs but does not count a replay twice", () => {
  const common = { v: 1 as const, ts: "2026-11-20T02:00:00.000Z", session: "s", turn: "t1" };
  const a: EventEnvelope = {
    ...common,
    seq: 3,
    run: "t1.a",
    event: { type: "tool.called", name: "quote", call: "call-1", label: "报价", args: {} },
  };
  const b: EventEnvelope = { ...a, seq: 4, run: "t1.b" };
  expect(overviewFacts([a, b, a]).tools).toBe(2);
});

test("report links use the source's citation number and recorded evidence ID", () => {
  const end: EventEnvelope = {
    v: 1,
    seq: 5,
    ts: "2026-11-20T02:00:00.000Z",
    session: "a",
    turn: "t1",
    event: {
      type: "turn.completed",
      answer: "观察 [e9]",
      durationMs: 145,
      usage: { inputTokens: 0, outputTokens: 0 },
      sources: [{ n: 1, id: "e9", tool: "price_history", label: "600519.SH", source: "Tushare" }],
    },
  };
  expect(overviewFacts([end]).sources.map((s) => [s.n, s.id])).toEqual([[1, "e9"]]);
  expect(overviewFacts([end]).durationMs).toBe(145);
  expect(overviewFacts([]).durationMs).toBeUndefined();
});

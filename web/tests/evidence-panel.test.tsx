import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EvidencePanel, type EvidenceSeries } from "../src/EvidencePanel";
import { aggregateBars, relativeCloses } from "../src/evidence-bars";

const history: EvidenceSeries = {
  evidence: "e1",
  symbol: "600519.SH",
  source: "Tushare",
  asOf: "2026-11-18",
  priceBasis: "unadjusted",
  currency: "CNY",
  bars: [
    { date: "2026-11-16", open: 10, high: 12, low: 9, close: 11, volume: 10300 },
    { date: "2026-11-18", open: null, high: 11, low: 9, close: 10, volume: null },
  ],
};

test("the research snapshot displays its source, cutoff and original incomplete rows", () => {
  const html = renderToStaticMarkup(<EvidencePanel series={[history]} />);
  for (const text of [
    "Tushare",
    "2026-11-18",
    "未复权",
    "10,300",
    "缺失",
    "2026-11-16",
    "<caption",
    'scope="col"',
  ]) {
    expect(html).toContain(text);
  }
});

test("a report link selects the cited series when multiple snapshots exist", () => {
  const second = { ...history, evidence: "e9", symbol: "000001.SZ", source: "second-data-source" };
  expect(renderToStaticMarkup(<EvidencePanel series={[history, second]} selectedEvidence="e9" />)).toContain(
    "second-data-source",
  );
});

test("historical tasks without retained OHLCV do not show synthetic prices", () => {
  const html = renderToStaticMarkup(<EvidencePanel series={[]} />);
  expect(html).toContain("暂无行情证据");
  expect(html).not.toContain("600519.SH");
});

test("weekly bars use the first open and last close, preserving unknown totals and the last observed date", () => {
  expect(aggregateBars(history.bars, "week")).toEqual([
    { date: "2026-11-18", open: 10, high: 12, low: 9, close: 10, volume: null },
  ]);
  expect(aggregateBars(history.bars, "day")).toEqual(history.bars);
});

test("the observed return uses the first recorded close and preserves missing points", () => {
  const bars = [null, 101, null, 105].map((close, i) => ({
    ...history.bars[0],
    date: `2026-11-${17 + i}`,
    close,
  }));
  const result = relativeCloses(bars);
  expect(result.base?.date).toBe("2026-11-18");
  expect(result.changes.slice(0, 3)).toEqual([null, 0, null]);
  expect(result.changes[3]?.toFixed(2)).toBe("3.96");
  expect(relativeCloses([{ ...bars[0], close: 0 }, bars[3]]).changes).toEqual([null, null]);
  expect(relativeCloses([bars[0]]).base).toBeUndefined();
  const trailingGap = relativeCloses([...bars, { ...bars[0], date: "2026-11-21" }]);
  expect(trailingGap.last?.date).toBe("2026-11-20");
  expect(trailingGap.change?.toFixed(2)).toBe("3.96");
  expect(trailingGap.changes.at(-1)).toBeNull();
});

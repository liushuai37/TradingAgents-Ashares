import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChanlunReadout, readChanlunSnapshot } from "../src/ChanlunEvidence";
import { EvidencePanel, type EvidenceSeries } from "../src/EvidencePanel";
import { ReportView } from "../src/ReportView";
import { aggregateBars, candlesFor, formatChange, relativeCloses } from "../src/evidence-bars";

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

test("a retained snapshot has an original price chart and an independent daily Chan chart", () => {
  const html = renderToStaticMarkup(<EvidencePanel series={[history]} researchId="task-1" />);
  const raw = html.indexOf('aria-label="原始 K 线图"');
  const chan = html.indexOf('aria-label="缠论分析图"');
  expect(raw).toBeGreaterThan(-1);
  expect(chan).toBeGreaterThan(raw);
  const priceChart = html.slice(raw, chan);
  expect(priceChart).toContain('role="img"');
  expect(priceChart).toContain("指标与图层");
  expect(priceChart).not.toContain("缠论");
  const analysis = html.slice(chan);
  expect(analysis).toContain('role="img"');
  expect(analysis).toContain("起点与范围对照");
  expect(analysis).toContain("缠论计算核对");
  expect(analysis).not.toContain("指标与图层");
  expect(renderToStaticMarkup(<EvidencePanel series={[history]} />)).not.toContain("缠论分析图");
});

test("the report itself exposes a collapsed inspector for each nonempty daily snapshot", () => {
  const report = {
    title: "研究报告",
    question: "核对区间",
    at: "2026-11-18T08:00:00Z",
    model: "offline",
    version: "1",
    parts: [],
    sources: [],
  };
  const renderReport = (series: EvidenceSeries[]) =>
    renderToStaticMarkup(
      <ReportView
        report={report}
        sources={[]}
        taskId="task-1"
        cutoff="2026-11-18"
        series={series}
        onEvidence={() => {}}
      />,
    );
  const second = { ...history, symbol: "000001.SZ", evidence: "e2" };
  const empty = { ...history, evidence: "e3", bars: [] };
  const html = renderReport([history, second, empty]);
  expect(html).toContain("<h3>行情证据</h3>");
  expect(html).toContain("缠论计算核对 · 600519.SH · e1");
  expect(html).toContain("缠论计算核对 · 000001.SZ · e2");
  expect(html).not.toContain("正在读取缠论");
  expect(html).not.toContain("· e3");
  expect(renderReport([empty])).not.toContain("缠论计算核对");
  expect(renderReport([])).not.toContain("行情证据");
});

test("the P1 table keeps source dates, first observation and confirmation separate", () => {
  const center = "2026-11-18T15:00:00+08:00",
    observed = "2026-11-19T15:00:00+08:00";
  const proof = {
    symbol: history.symbol,
    period: "1d",
    rule_version: "chanlun-p1-v1",
    data_version: "sample",
    as_of: "2026-11-20T23:59:59.999999+08:00",
    evidence_ids: ["e1"],
    availability_basis: "按收盘时间回放",
    pending_ids: [],
    macd: [],
    merged_bars: [
      {
        id: "m:e1/18",
        low: "11.00",
        high: "15.00",
        high_at: center,
        low_at: center,
        end_at: center,
        raw_ids: ["e1/18"],
        status: "confirmed",
      },
    ],
    fractals: [
      {
        center_id: "m:e1/18",
        kind: "top",
        price: "15.00",
        endpoint_at: center,
        available_at: observed,
        confirmed_at: null,
        status: "candidate",
      },
    ],
  };
  const matched = readChanlunSnapshot(proof, history.symbol, "e1", "2026-11-20");
  expect(matched).toBeDefined();
  if (!matched) throw new Error("unreadable snapshot");
  const html = renderToStaticMarkup(<ChanlunReadout data={matched} />);
  for (const text of ["11.00 / 2026-11-18", "顶 · 15.00 / 2026-11-18", "2026-11-19", "待确认", "e1/18"])
    expect(html).toContain(text);
  expect(readChanlunSnapshot(proof, history.symbol, "e2", "2026-11-20")).toBeUndefined();
  expect(readChanlunSnapshot(proof, history.symbol, "e1", "2026-11-19")).toBeUndefined();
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
  const zeroEnd = relativeCloses([100, 110, 0].map((close, i) => ({ ...bars[i], close })));
  expect(zeroEnd.last?.date).toBe(bars[2].date);
  expect(zeroEnd.change).toBe(-100);
});

test("week and month start new candles only at the selected calendar boundary", () => {
  const bars = ["2025-12-31", "2026-01-02", "2026-01-05"].map((date, i) => ({
    date,
    open: 10 + i,
    high: 14 + i,
    low: 8 + i,
    close: 12 + i,
    volume: 100 + i,
  }));
  expect(aggregateBars(bars, "week")).toEqual([
    { date: "2026-01-02", open: 10, high: 15, low: 8, close: 13, volume: 201 },
    bars[2],
  ]);
  expect(aggregateBars(bars, "month")).toEqual([
    bars[0],
    { date: "2026-01-05", open: 11, high: 16, low: 9, close: 14, volume: 203 },
  ]);
  expect(bars[0].date).toBe("2025-12-31");
});

test("chart data skips missing OHLC and distinguishes truly zero volume from missing volume", () => {
  const bar = history.bars[0];
  const candles = candlesFor([
    { ...bar, close: null },
    { ...bar, volume: 0 },
    { ...bar, volume: null },
  ]);
  expect(candles).toHaveLength(2);
  expect(candles[0].timestamp).toBe(Date.parse("2026-11-16T00:00:00+08:00"));
  expect(candles[0].volume).toBe(0);
  expect(candles[1]).not.toHaveProperty("volume");
  expect([null, 0, 3.96, -2].map(formatChange)).toEqual(["缺失", "0.00%", "+3.96%", "-2.00%"]);
});

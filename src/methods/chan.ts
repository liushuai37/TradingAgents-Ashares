import {
  type MethodBar,
  type MethodInput,
  type Overlay,
  type Point,
  resultHeader,
  type Signal,
  visibleBars,
} from "./contract.js";

type WaveBar = { start: string; high: number; low: number; highDate: string; lowDate: string };
type Pivot = Point & { index: number; top: boolean; confirmedAt: string };
type Stroke = { start: Pivot; end: Pivot; confirmedAt: string };
type LayerBook = { overlays: Overlay[]; signals: Signal[]; evidenceIds: string[] };

function mergedBar(a: WaveBar, b: WaveBar, direction: -1 | 0 | 1): WaveBar {
  // Before the first directional pair, retain the outer envelope.
  const high = direction < 0 ? Math.min(a.high, b.high) : Math.max(a.high, b.high);
  const low = direction > 0 ? Math.max(a.low, b.low) : Math.min(a.low, b.low);
  return {
    start: a.start,
    high,
    low,
    highDate: high === a.high ? a.highDate : b.highDate,
    lowDate: low === a.low ? a.lowDate : b.lowDate,
  };
}

function stepDirection(last: WaveBar, bar: WaveBar) {
  if (bar.high > last.high && bar.low > last.low) return 1;
  if (bar.high < last.high && bar.low < last.low) return -1;
  return 0;
}
function normalize(bars: readonly MethodBar[]) {
  const runs: WaveBar[][] = [];
  let active: WaveBar[] = [];
  let direction: -1 | 0 | 1 = 0;
  for (const { date, high, low } of bars) {
    if (high === null || low === null) {
      active = [];
      direction = 0;
      continue;
    }
    if (!active.length) runs.push(active);
    const bar = { start: date, high, low, highDate: date, lowDate: date };
    const last = active.at(-1);
    if (!last) {
      active.push(bar);
      continue;
    }
    const step = stepDirection(last, bar);
    if (step) {
      direction = step;
      active.push(bar);
    } else active[active.length - 1] = mergedBar(last, bar, direction);
  }
  return runs;
}

function fractals(bars: WaveBar[]): Pivot[] {
  const points: Pivot[] = [];
  for (let i = 1; i + 2 < bars.length; i++) {
    const left = bars[i - 1]!,
      mid = bars[i]!,
      right = bars[i + 1]!;
    const top = mid.high > left.high && mid.high > right.high;
    const bottom = mid.low < left.low && mid.low < right.low;
    if (!top && !bottom) continue;
    // The next non-contained bar seals the right neighbor.
    points.push({
      index: i,
      top,
      date: top ? mid.highDate : mid.lowDate,
      price: top ? mid.high : mid.low,
      confirmedAt: bars[i + 2]!.start,
    });
  }
  return points;
}
function moreExtreme(current: Pivot, next: Pivot) {
  return next.top ? next.price > current.price : next.price < current.price;
}
function confirmedStrokes(pivots: Pivot[]) {
  const strokes: Stroke[] = [];
  let previous: Pivot | undefined, current: Pivot | undefined;
  for (const next of pivots) {
    if (!current) {
      current = next;
      continue;
    }
    if (current.top === next.top) {
      if (moreExtreme(current, next)) current = next;
      continue;
    }
    if (next.index - current.index < 4 || !moreExtreme(current, next)) continue;
    if (previous) strokes.push({ start: previous, end: current, confirmedAt: next.confirmedAt });
    previous = current;
    current = next;
  }
  return strokes;
}
function mark(
  book: LayerBook,
  id: string,
  kind: Overlay["kind"],
  label: string,
  points: Point[],
  confirmedAt: string,
) {
  book.overlays.push({
    id,
    kind,
    label,
    points: points.map(({ date, price }) => ({ date, price })),
    confirmedAt,
    evidenceIds: book.evidenceIds,
  });
}
function signal(
  book: LayerBook,
  id: string,
  label: string,
  direction: Signal["direction"],
  stroke: Stroke,
  invalidation: string,
) {
  book.signals.push({
    id,
    label,
    date: stroke.end.date,
    confirmedAt: stroke.confirmedAt,
    direction,
    invalidation,
    evidenceIds: book.evidenceIds,
  });
}
function overlap(strokes: Stroke[]) {
  const low = Math.max(...strokes.map((s) => Math.min(s.start.price, s.end.price)));
  const high = Math.min(...strokes.map((s) => Math.max(s.start.price, s.end.price)));
  return low < high ? { low, high } : null;
}
function momentum(s: Stroke) {
  return Math.abs(s.end.price / s.start.price - 1) / (s.end.index - s.start.index);
}
// A new extreme on a weaker same-direction stroke is a candidate for further study.
function divergence(book: LayerBook, first: Stroke, third: Stroke) {
  const up = third.end.top;
  const beyond = up ? third.end.price > first.end.price : third.end.price < first.end.price;
  if (!beyond || momentum(third) >= momentum(first)) return;
  signal(
    book,
    "div-" + third.end.date,
    up ? "上行力度背驰候选" : "下行力度背驰候选",
    up ? "bearish" : "bullish",
    third,
    up ? "后续同向笔再创新高且单位归一K线涨幅恢复。" : "后续同向笔再创新低且单位归一K线跌幅恢复。",
  );
}

// The first three overlapping strokes seed a fixed, non-overlapping study zone.
// Test its first departure and retracement only after both strokes have been confirmed.
function zones(book: LayerBook, strokes: Stroke[]) {
  for (let i = 0; i + 2 < strokes.length; i++) {
    const first = strokes[i]!,
      third = strokes[i + 2]!;
    const range = overlap(strokes.slice(i, i + 3));
    if (!range) continue;
    mark(
      book,
      "zone-" + first.start.date,
      "zone",
      "笔级三笔重叠中枢",
      [
        { date: first.start.date, price: range.low },
        { date: third.end.date, price: range.high },
      ],
      third.confirmedAt,
    );
    const depart = strokes[i + 3],
      retest = strokes[i + 4];
    if (depart && retest) {
      if (depart.end.top && retest.end.price > range.high)
        signal(
          book,
          "third-buy-" + retest.end.date,
          "三买候选",
          "bullish",
          retest,
          "后续收盘回落至中枢上沿或以下。",
        );
      if (!depart.end.top && retest.end.price < range.low)
        signal(
          book,
          "third-sell-" + retest.end.date,
          "三卖候选",
          "bearish",
          retest,
          "后续收盘回升至中枢下沿或以上。",
        );
    }
    i += 2;
  }
}
// Conservative segment variant: overlapping start, progress on the third stroke,
// then a counter-stroke through the previous retracement confirms the endpoint.
function segments(book: LayerBook, strokes: Stroke[]) {
  for (let i = 0; i + 3 < strokes.length; i++) {
    const first = strokes[i]!,
      pullback = strokes[i + 1]!,
      third = strokes[i + 2]!,
      breaker = strokes[i + 3]!;
    if (!overlap([first, pullback, third])) continue;
    const up = first.end.top;
    const advance = up ? third.end.price > first.end.price : third.end.price < first.end.price;
    const broke = up ? breaker.end.price < pullback.end.price : breaker.end.price > pullback.end.price;
    if (advance && broke) {
      mark(
        book,
        "seg-" + first.start.date,
        "line",
        up ? "上行线段（破笔确认）" : "下行线段（破笔确认）",
        [first.start, third.end],
        breaker.confirmedAt,
      );
      i += 2;
    }
  }
}
export function analyzeChan(input: MethodInput) {
  const bars = visibleBars(input);
  const book: LayerBook = { overlays: [], signals: [], evidenceIds: input.evidenceIds };
  for (const run of normalize(bars)) {
    const pivots = fractals(run),
      strokes = confirmedStrokes(pivots);
    for (const p of pivots)
      mark(book, "fx-" + p.date, "point", p.top ? "顶分型" : "底分型", [p], p.confirmedAt);
    strokes.forEach((s, i) => {
      mark(
        book,
        "pen-" + s.end.date,
        "line",
        s.end.top ? "上行笔" : "下行笔",
        [s.start, s.end],
        s.confirmedAt,
      );
      if (i >= 2) divergence(book, strokes[i - 2]!, s);
    });
    zones(book, strokes);
    segments(book, strokes);
  }
  const order = (a: { confirmedAt: string; id: string }, b: { confirmedAt: string; id: string }) =>
    a.confirmedAt.localeCompare(b.confirmedAt) || a.id.localeCompare(b.id);
  book.signals.sort(order);
  book.overlays.sort(order);
  const count = (prefix: string) => book.overlays.filter((o) => o.id.startsWith(prefix)).length;
  const statistics = {
    fractals: count("fx-"),
    strokes: count("pen-"),
    segments: count("seg-"),
    zones: count("zone-"),
  };
  return {
    ...resultHeader("chan-theory", input),
    overlays: book.overlays,
    signals: book.signals,
    summary: `日线 ${bars.length} 条，截至 ${input.asOf} 确认分型 ${statistics.fractals} 个、笔 ${statistics.strokes} 笔、破笔线段 ${statistics.segments} 段、三笔重叠区 ${statistics.zones} 个。`,
    notes: [
      "日线笔级研究。分型等待右侧合并K线封闭，笔等待下一反向端点锁定。缺失高低价时重新起算。",
      "背驰候选比较同向笔的单位归一K线涨跌幅。三类点候选要求离开中枢后的回试保持在区间外；一、二类点和更高级别走势需额外级别与走势证据。",
      "线段采用三笔重叠、创新极值及反笔破坏的保守操作口径。每个图层均按确认日可见。",
    ],
    details: { level: "日线笔级", statistics },
  };
}

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChanRangeCompare, RangeResults } from "../src/ChanRangeCompare";
import {
  comparePath,
  comparisonResult,
  comparisonStart,
  rangeDates,
  rangeOverlay,
} from "../src/chan-range-data";
import { chanLayer } from "../src/chanlun-layers";
import { rectangle } from "../src/chart-layers";

const first = "2026-10-12";
const last = "2026-10-22";
const evidence = { taskId: "day/2", evidence: "e 3", source: "冻结日线", start: first, end: last, count: 2 };

test("expansion keeps the available boundary unless an earlier frozen source is selected", () => {
  const days = rangeDates([last, first, "2026-12-01", last], last);
  expect(days).toEqual([first, last]);
  expect(comparisonStart("expand", days, first)).toBe(first);
  expect(comparisonStart("expand", days, last)).toBe(first);
  expect(comparisonStart("expand", days, first, { ...evidence, start: "2026-09-01" })).toBe("2026-09-01");
  expect(comparisonStart("start", days, first)).toBe(last);
  expect(comparisonStart("start", days, last)).toBe("");
});
const points = [
  { date: first, price: 12 },
  { date: last, price: 13 },
];
const segment = chanLayer.parse({
  id: "same-segment",
  group: "segments",
  kind: "line",
  label: "上行线段",
  level: 0,
  status: "candidate",
  points,
  endpointAt: last,
  availableAt: last,
  confirmedAt: null,
  revisionAvailableAt: last,
  revision: 1,
  ruleIds: ["A04"],
  parentIds: [],
  evidenceIds: ["e 3"],
  invalidation: null,
  basis: {},
});

test("two runs keep their anchors and candidate styles even when the engine assigns the same ID", () => {
  const a = rangeOverlay(segment, "baseline");
  const b = rangeOverlay(segment, "comparison");
  expect(a.overlay.points).toEqual(b.overlay.points);
  expect(a.overlay.points?.[1]).toEqual({ timestamp: Date.parse(`${last}T00:00:00+08:00`), value: 13 });
  expect(a.overlay.id).not.toBe(b.overlay.id);
  expect(a.evidence).toBe(a.overlay.id as string);
  expect(b.evidence).toBe(b.overlay.id as string);
  expect(a.overlay.styles.line.color).not.toBe(b.overlay.styles.line.color);
  expect(a.overlay.styles.line.size).toBeGreaterThan(b.overlay.styles.line.size);
  expect(a.overlay.zLevel).toBeLessThan(b.overlay.zLevel);
  expect(a.overlay.styles.line.style).toBe("dashed");
  expect(b.overlay.styles.line.style).toBe("dashed");
  expect(rangeOverlay({ ...segment, status: "confirmed" }, "comparison").overlay.styles.line.style).toBe(
    "solid",
  );
  const dot = { ...segment, kind: "point" as const };
  expect(rangeOverlay(dot, "baseline").overlay.extendData).toEqual({
    label: "基·候选·上行线段",
    below: false,
  });
  expect(rangeOverlay(dot, "comparison").overlay.extendData).toEqual({
    label: "对·候选·上行线段",
    below: true,
  });
});

test("coincident centers render both borders and fills on the same date and price anchors", () => {
  const center = chanLayer.parse({
    ...segment,
    id: "same-center",
    group: "centers",
    kind: "zone",
    label: "中枢",
    basis: { zd: "12", zg: "13" },
  });
  const a = rangeOverlay(center, "baseline").overlay;
  const b = rangeOverlay(center, "comparison").overlay;
  expect([a.id, b.id]).toEqual(["baseline/same-center", "comparison/same-center"]);
  expect(a.zLevel).toBeLessThan(b.zLevel);
  expect(a.styles.rect.borderSize).toBeGreaterThan(b.styles.rect.borderSize);
  expect(a.styles.rect.borderColor).not.toBe(b.styles.rect.borderColor);
  expect(a.styles.rect.color).not.toBe(b.styles.rect.color);
  const anchors = points.map(({ date, price }) => ({
    timestamp: Date.parse(`${date}T00:00:00+08:00`),
    value: price,
  }));
  const draw = rectangle.createPointFigures;
  if (!draw) throw new Error("Missing rectangle drawing callback");
  const coordinates = [
    { x: 20, y: 80 },
    { x: 140, y: 45 },
  ];
  for (const overlay of [a, b]) {
    expect(overlay.name).toBe(rectangle.name);
    expect(overlay.points).toEqual(anchors);
    const figure = draw({ coordinates, overlay } as unknown as Parameters<typeof draw>[0]);
    expect(figure).toMatchObject({
      type: "rect",
      attrs: { x: 20, y: 45, width: 120, height: 35 },
      styles: { style: "stroke_fill", ...overlay.styles.rect, borderStyle: "dashed" },
    });
  }
});

test("only expansion can request another evidence series, with paths and dates scoped to the selected task", () => {
  const get = (mode: "start" | "expand") =>
    new URL(comparePath("day/1", "e 1", last, mode, first, last, evidence), "https://local");
  expect(get("expand").pathname).toContain("day%2F1/chanlun/compare");
  expect(Object.fromEntries(get("expand").searchParams)).toEqual({
    mode: "expand",
    asOf: last,
    start: first,
    baselineStart: last,
    evidence: "e 1",
    rangeTask: "day/2",
    rangeEvidence: "e 3",
  });
  expect(get("start").searchParams.has("rangeEvidence")).toBe(false);
});

test("the regular chart is visible before the user opens and runs a comparison", () => {
  const html = renderToStaticMarkup(
    <ChanRangeCompare taskId="task" symbol="000001.SZ" asOf={last} evidence="e1" dates={[first, last]}>
      <p>普通行情图</p>
    </ChanRangeCompare>,
  );
  expect(html).toContain("普通行情图");
  expect(html).toContain("起点与范围对照");
  expect(html).not.toContain("生成对照");
  expect(html).not.toContain("正在按两个起点重算");
});

test("the default shows one candle chart, both source ranges, and exact values of changed structures", () => {
  const bar = { date: last, open: 12, high: 13, low: 11, close: 13, volume: 22 };
  const panel = {
    start: last,
    end: last,
    bars: [bar],
    dataVersion: "base-v1",
    sources: [evidence],
    chart_layers: [segment],
  };
  const summary = {
    start: first,
    end: last,
    status: "candidate",
    level: 0,
    availableAt: last,
    confirmedAt: null,
    revisionAvailableAt: last,
    points,
    basis: {},
  };
  const result = comparisonResult.parse({
    asOf: last,
    mode: "expand",
    symbol: "000001.SZ",
    priceBasis: "unadjusted",
    ruleVersion: "library-v2",
    commonStart: last,
    commonEnd: last,
    baseline: panel,
    comparison: {
      ...panel,
      start: first,
      bars: [{ ...bar, date: first }, bar],
      dataVersion: "comparison-v1",
    },
    diff: {
      counts: { added: 0, removed: 0, changed: 1, unchanged: 0 },
      items: [
        {
          change: "changed",
          group: "segments",
          label: "上行线段",
          fields: ["points", "status"],
          before: summary,
          after: {
            ...summary,
            points: [points[0], { date: last, price: 13.5 }],
            status: "confirmed",
            confirmedAt: last,
          },
        },
      ],
    },
  });
  const html = renderToStaticMarkup(<RangeResults result={result} />);
  expect(html.match(/role="img"/g)).toHaveLength(1);
  expect(html).toContain('aria-pressed="true">同图叠加');
  for (const term of [
    "并排双图",
    "基准图层",
    "对照图层",
    "基准行情明细（1）",
    "对照行情明细（2）",
    "共同截止日",
    "共同区间的结构差异",
    "上行线段",
    "13.5",
    "已确认",
    "待确认",
    "锚点、状态",
    "library-v2",
  ])
    expect(html).toContain(term);
});

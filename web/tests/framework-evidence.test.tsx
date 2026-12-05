import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import { AuditResults, type RuleAudit } from "../src/frameworks/chanlun/ChanlunAudit";
import { type ObservationBody, ObservationGeometry } from "../src/frameworks/chanlun/Observation";
import { MinuteFacts, type MinuteState } from "../src/frameworks/MinuteResearch";
import { type Retained, RetainedEvidence } from "../src/frameworks/RunFrameworkEvidence";
import { StockFrameworkPanel } from "../src/frameworks/StockFrameworkPanel";

const day = "2026-12-02";
const pinned: Retained = {
  frameworkId: "chanlun",
  instanceId: "i",
  stateId: "frozen-at-t1",
  symbol: "601398.SH",
  asOf: day,
  t0: "2006-10-27",
  ruleVersion: "r",
  dataVersion: "d",
  samplingPeriod: "1d",
  summary: { counts: { centers: 0 }, strokeStructureCounts: { centers: 23, moves: 4 } },
};
function evidence(rows: Retained[], cutoff = day, coverage: "captured" | "unrecorded" = "captured") {
  return render(
    <RetainedEvidence
      path="/api/research/sessions/test/runs/test/frameworks"
      data={{ frameworks: rows, evidenceAsOf: day, coverage }}
      symbol="601398.SH"
      cutoff={cutoff}
    />,
  );
}
test("historical evidence uses the run identity, refuses future dates and unrelated stocks and handles old reports", () => {
  expect(evidence([pinned])).toContain("frozen-at-t1");
  expect(evidence([pinned])).toContain("笔级中枢</dt><dd>23");
  for (const html of [
    evidence([{ ...pinned, asOf: "2026-12-03" }]),
    evidence([{ ...pinned, symbol: "600000.SH" }]),
    evidence([pinned], "2026-11-30"),
  ]) {
    expect(html).toContain("不一致");
    expect(html).not.toContain("frozen-at-t1");
  }
  expect(evidence([], day, "unrecorded")).toContain("本轮未留存框架观察");
  expect(evidence([], day, "unrecorded")).not.toContain("/states");
  expect(render(<StockFrameworkPanel symbol="600000.SH" />)).not.toContain("结构图");
});

test("observation geometry uses the as-of prefix with a real core and outer interval", () => {
  const fixture: ObservationBody = {
    bars: ["2026-11-30", day, "2026-12-03"].map((date) => ({ date, high: "20", low: "15", close: "18" })),
    strokes: [],
    segments: [],
    centers: [],
    moves: [],
    stroke_structure: {
      moves: [],
      centers: [
        {
          id: "c",
          start: "2026-11-30",
          end: day,
          status: "confirmed",
          zd: "17",
          zg: "19",
          dd: "15",
          gg: "20",
          children: [],
        },
      ],
    },
  };
  const html = render(<ObservationGeometry data={fixture} asOf={day} />);
  expect(html).toContain("中枢核心 17 至 19");
  expect(html.match(/<rect/g)?.length).toBe(2);
  expect(html).not.toContain("2026-12-03");
});

test("audit exposes real difference onset, full-set confirmation range and strict-only layers", () => {
  const sample = {
    kind: "strictOnly",
    strict: { id: "s", start: "2006-11-01", firstSeenAt: "2006-11-08" },
    library: null,
    differences: [],
  };
  const paired = {
    layer: "strokes",
    label: "笔",
    comparison: "paired",
    strictCount: 2,
    libraryCount: 1,
    matched: 1,
    equal: 1,
    changed: 0,
    strictOnly: 1,
    libraryOnly: 0,
    samples: [],
    firstDifference: sample,
    firstDifferenceDate: "2006-11-08",
    strictStatuses: { confirmed: 1, forming: 1 },
    confirmationRange: { strict: { first: "2007-02-01", last: day }, library: null },
  };
  const audit: RuleAudit = {
    asOf: day,
    stateId: "s",
    auditVersion: "a1",
    input: { bars: 3, firstBar: "2006-11-01", lastBar: day, priceBasis: "hfq" },
    rules: { strict: "r1", library: "r2" },
    layers: [
      paired,
      {
        ...paired,
        layer: "strokeCenters",
        label: "笔级中枢",
        comparison: "strict-only",
        libraryCount: null,
        firstDifference: null,
      },
    ],
  };
  const html = render(<AuditResults audit={audit} />);
  expect(html).toContain("最早可见于 2006-11-08");
  expect(html).toContain("2007-02-01 至 2026-12-02");
  expect(html).toContain("无对应层");
  expect(html).toContain("形成中 1");
});
test("minute coverage distinguishes a revision gap from zero published data", () => {
  const state: MinuteState = {
    stateId: "s",
    symbol: "601398.SH",
    tradeDate: day,
    dataVersion: "epoch:2",
    generation: 1,
    ruleVersion: "r",
    coverage: { status: "observed_only" },
    status: "gap",
    barCount: 1,
    counts: { merged: 1 },
    sourceMinutes: [
      { minuteEndAt: "2026-12-02T01:31:00Z", releaseId: 2, source: "shared", high: "11", low: "10" },
    ],
    continuity: [{ from: "2026-12-02T01:31:00Z", to: "2026-12-02T01:31:00Z", bars: 1 }],
  };
  const html = render(<MinuteFacts state={state} />);
  expect(html).toContain("缺口前最后记录的版本");
  expect(html).toContain("1 根已观测分钟");
  expect(html).toContain("09:31");
  expect(html).toContain("shared");
  expect(
    render(<MinuteFacts state={{ ...state, status: "unpublished", barCount: 0, sourceMinutes: [] }} />),
  ).toContain("尚未发布");
});

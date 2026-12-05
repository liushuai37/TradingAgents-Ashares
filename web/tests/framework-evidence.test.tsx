import { expect, test } from "bun:test";
import { RecoveryFacts, type RecoveryState } from "../src/frameworks/MinuteRecovery";
import { minuteHref, parseRecovery } from "../src/frameworks/minute-route";

test("minute sharing validates stock, date, frozen rule state and replay cutoff", () => {
  const symbol = "601398.SH",
    day = "2026-12-02",
    state = "a".repeat(64);
  const link = minuteHref(symbol, { day, state, through: "11:30" });
  expect(parseRecovery(link, symbol, day)).toEqual({ day, state, through: "11:30" });
  expect(parseRecovery(link, "600519.SH", day)).toBeUndefined();
  expect(parseRecovery(link, symbol, "2026-11-30")).toBeUndefined();
  expect(parseRecovery(minuteHref(symbol, { day, state: "bad" }), symbol, day)).toBeUndefined();
  expect(parseRecovery(minuteHref(symbol, { day, through: "12:30" }), symbol, day)).toBeUndefined();
});
import { renderToStaticMarkup as render } from "react-dom/server";
import { AuditPageRows, AuditResults, type RuleAudit } from "../src/frameworks/chanlun/ChanlunAudit";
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
test("audit object pages show native evidence, prices and observation dates for the displayed layer", () => {
  const html = render(<AuditPageRows page={{stateId:"s",asOf:day,input:{digest:"d"},auditVersion:"a",
    rules:{strict:"a",library:"b"},layer:"strokeCenters",kind:null,from:"2025-12-31",to:day,
    comparison:"strict-only",offset:0,nextOffset:null,total:1,items:[{kind:"strictOnly",matchedBy:[],differences:[],
      strict:{id:"center:L0:stroke:2025-07-30",start:"2025-07-30",end:"2026-09-02",confirmedAt:"2025-12-23",
        level:0,status:"confirmed",zd:"18.14924",zg:"19.37554"},library:null}]}} />);
  for (const field of ["center:L0:stroke:2025-07-30","笔级观察","已确认","L0","中枢上沿","19.37554","2025-12-23"]) expect(html).toContain(field);
  expect(html).not.toContain("库内规则");
});

test("historical recovery discloses acquisition, timeline and packet identity independently of live coverage", () => {
  const at = "2026-12-05T18:00:00+08:00";
  const state: RecoveryState = {
    symbol: "601398.SH",
    tradeDate: day,
    frameworkId: "chanlun",
    samplingPeriod: "1m",
    ruleVersion: "rule",
    evidenceKind: "historical-recovery",
    packetState: "partial",
    packetExpired: true,
    packetVersion: 3,
    dataVersion: "v3",
    packetDigest: "raw-digest",
    stateId: "state-digest",
    source: "历史供应源",
    availableAt: at,
    acquiredAt: at,
    expiresAt: at,
    consumedAt: at,
    coverage: { status: "partial" },
    barCount: 2,
    minuteLabel: "start",
    lastMinuteEndAt: day + "T09:33:00+08:00",
    internalMissingSlotCount: 1,
    through: null,
    sourceMinutes: [],
    continuity: [
      { from: day + "T09:31:00+08:00", to: day + "T09:31:00+08:00", bars: 1 },
      { from: day + "T09:33:00+08:00", to: day + "T09:33:00+08:00", bars: 1 },
    ],
    layers: { merged: [] },
    counts: { merged: 2, centers: 0 },
  };
  const html = render(<RecoveryFacts state={state} />);
  for (const expected of [
    "历史补数",
    "部分覆盖",
    "本次观察 2 根",
    "区间起点",
    "研究侧实际留存",
    "首末观测间缺 1",
    "历史供应源",
    "raw-digest",
    "state-digest",
    "线段级中枢",
  ])
    expect(html).toContain(expected);
  expect(html).not.toContain("第 3 代");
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

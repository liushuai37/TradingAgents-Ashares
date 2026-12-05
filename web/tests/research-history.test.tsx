import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HistoryRunCard } from "../src/ResearchHistorySearch";
import { RunSearchForm } from "../src/RunSearchForm";
import {
  initialSearch,
  parseSearch,
  runSearchHref,
  searchBody,
  searchProblem,
  selectRun,
  type HistoryRun,
} from "../src/research-history";

const version = "a".repeat(64);
const route = {
  ...initialSearch,
  filters: {
    symbol: "601398.SH",
    signalKind: "turtleEntry",
    frameworkId: "turtle",
    ruleVersion: "海龟 1.0",
    sessionId: "s + 1",
    materialId: "skill.review",
    materialVersion: version,
    minReturnPct: "-1",
    maxReturnPct: "0",
    from: "2025-12-31",
    to: "2026-12-02",
  },
  offset: 10,
  limit: 10,
  anchor: "2026-12-02T15:00:00+08:00",
  picks: ["first/x", "second+y"],
};

test("search and comparison deep links round-trip all filters, paging, pinned knowledge time and cross-page selections", () => {
  const comparison = runSearchHref(route, "comparison");
  expect(comparison).toContain("panel=comparison");
  expect(parseSearch(comparison)).toEqual(route);
  expect(parseSearch(runSearchHref(parseSearch(comparison)))).toEqual(route);
  expect(searchBody(route)).toMatchObject({
    symbol: "601398.SH",
    knownAt: route.anchor,
    minReturnPct: -1,
    maxReturnPct: 0,
    sessionId: "s + 1",
    limit: 10,
    offset: 10,
  });
  expect(searchBody(route)).not.toHaveProperty("picks");
  expect(searchBody({ ...route, filters: { knownAt: "2025-12-01T00:00:00Z" } }).knownAt).toBe(
    "2025-12-01T00:00:00Z",
  );
  expect(
    parseSearch("#view=sessions&panel=search&offset=-1&limit=200&left=x&right=x&symbol=601398.sh"),
  ).toEqual({ ...initialSearch, filters: { symbol: "601398.SH" }, picks: ["x"] });
  expect(selectRun(route.picks, route.picks[0])).toEqual([route.picks[1]]);
  expect(selectRun(route.picks, "third")).toEqual(route.picks);
  expect(selectRun([route.picks[0]], route.picks[1])).toEqual(route.picks);
});

test("invalid ranges, SHA or knowledge time have actionable feedback before querying", () => {
  for (const filters of [
    { from: "2025-02-30" },
    { from: "2026-12-02", to: "2026-11-30" },
    { minReturnPct: "0", maxReturnPct: "-1" },
    { maxReturnPct: "NaN" },
    { knownAt: "2026-12-02T10:00" },
    { materialVersion: "abc" },
  ])
    expect(searchProblem(filters)).not.toBe("");
  expect(searchProblem({ ...route.filters, knownAt: route.anchor })).toBe("");
  const html = renderToStaticMarkup(<RunSearchForm route={route} refresh={() => {}} />);
  for (const text of [
    "买卖点或海龟信号",
    "实际收益率",
    "知识截止时刻",
    "海龟 · 通道突破",
    "会话编号",
    "<details open",
    "海龟 1.0",
    version,
  ])
    expect(html).toContain(text);
});

const run: HistoryRun = {
  runId: "round-2",
  sessionId: "s/1",
  runNumber: 2,
  symbol: "601398.SH",
  mode: "tushare",
  date: "2026-12-02",
  createdAt: "2026-12-02T08:10:00Z",
  question: "复核突破",
  reportAvailable: true,
  reportHref: "#task=round-2&view=report",
  evidenceHref: "#task=round-2&view=studio",
  frameworks: [
    {
      frameworkId: "turtle",
      instanceId: "inst",
      asOf: "2026-12-02",
      observationId: "obs",
      dataVersion: "data",
      ruleVersion: "2.0",
    },
  ],
  methods: [],
  materials: [{ id: "skill.review", version }],
  signals: [{ kind: "turtleEntry", status: "confirmed", source: "turtle", evidence: "event-01" }],
  outcome: { reviewId: "review1", asOf: "2026-12-02", recordedAt: route.anchor, kind: "flat", returnPct: 0 },
};

test("each hit exposes its own report, journal, matching framework and exact material version; uncovered is distinct from zero", () => {
  const html = renderToStaticMarkup(<HistoryRunCard route={initialSearch} run={run} />);
  for (const text of [
    "第 2 轮",
    "海龟交易",
    "通道突破",
    "实际收益率 0%",
    "task=round-2&amp;view=report",
    "task=round-2&amp;view=studio",
    "session=s%2F1&amp;run=round-2",
    "event-01",
    "已确认",
    version,
    "ruleVersion=2.0",
    "materialVersion=",
  ])
    expect(html).toContain(text);
  const absent = renderToStaticMarkup(
    <HistoryRunCard
      route={route}
      run={{
        ...run,
        frameworks: [],
        materials: [],
        signals: [],
        outcome: null,
        reportAvailable: false,
        reportHref: null,
      }}
    />,
  );
  for (const text of ["此时无可用报告", "尚无关联交易复盘", "该轮尚无可检索的框架", "disabled"])
    expect(absent).toContain(text);
  expect(absent).not.toContain("view=report");
  expect(
    renderToStaticMarkup(
      <HistoryRunCard
        route={initialSearch}
        run={{ ...run, outcome: { ...run.outcome!, kind: "abstained", returnPct: null } }}
      />,
    ),
  ).toContain("未产生交易收益率");
});

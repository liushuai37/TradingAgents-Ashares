import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComparisonResult } from "../../src/data/ashares/comparison";
import { ComparisonResultView } from "../src/ComparisonResultView";
import { comparisonDraft, comparisonPath, comparisonResearch } from "../src/comparison-query";
import { workspacePage } from "../src/task-data";

const result: ComparisonResult = {
  query: {
    mode: "tushare",
    symbol: "600519.SH",
    benchmark: "000300.SH",
    asOf: "2025-10-13",
    from: "2025-10-01",
  },
  industry: { code: "801120.SI", name: "食品饮料", selection: "historical" },
  source: "Tushare",
  baseDate: "2025-10-09",
  endDate: "2025-10-13",
  summary: { stockPct: 3, industryPct: 2, benchmarkPct: 1, excessIndustryPp: 1, excessBenchmarkPp: 2 },
  notes: ["个股缺失一个交易日。"],
  points: [
    {
      date: "2025-10-09",
      stockClose: 100,
      adjFactor: 1.2,
      industryClose: 4900,
      benchmarkClose: 4500,
      stockPct: 0,
      industryPct: 0,
      benchmarkPct: 0,
    },
    {
      date: "2025-10-10",
      stockClose: null,
      adjFactor: null,
      industryClose: 4920,
      benchmarkClose: 4510,
      stockPct: null,
      industryPct: 0.40816,
      benchmarkPct: 0.22222,
    },
    {
      date: "2025-10-13",
      stockClose: 103,
      adjFactor: 1.2,
      industryClose: 4998,
      benchmarkClose: 4545,
      stockPct: 3,
      industryPct: 2,
      benchmarkPct: 1,
    },
  ],
};

test("a comparison opens directly from an empty workbench and automatic industry omits the request parameter", () => {
  expect(workspacePage("comparison", true)).toBe("comparison");
  const params = new URL(comparisonPath(result.query), "http://localhost").searchParams;
  expect(params.has("industry")).toBe(false);
  expect(params.get("from")).toBe("2025-10-01");
  const manual = new URL(comparisonPath({ ...result.query, industry: "801780.SI" }), "http://localhost");
  expect(manual.searchParams.get("industry")).toBe("801780.SI");
});

test("offline dates stay in the sample while a live month crosses year boundaries", () => {
  expect(comparisonDraft("offline", "2026-01-03")).toMatchObject({ symbol: "600519.SH", asOf: "2026-11-20" });
  expect(comparisonDraft("tushare", "2026-01-03")).toMatchObject({ from: "2025-12-05", asOf: "2026-01-03" });
});

test("a data query reuses its symbol and dates within the supported comparison window", () => {
  const params = new URLSearchParams({ symbol: "000001.sz", from: "2025-10-01", asOf: "2025-10-31" });
  const draft = () => comparisonDraft("tushare", "2026-11-25", params);
  expect(draft()).toMatchObject({ symbol: "000001.SZ", from: "2025-10-01", asOf: "2025-10-31" });
  params.set("from", "2020-01-01");
  expect(draft().from).toBe("2024-10-31");
  params.set("from", "2025-10-31");
  expect(draft().from).toBe("2025-10-02");
  params.set("asOf", "2099-01-01");
  params.set("from", "2026-04-31");
  expect(draft()).toMatchObject({ from: "2026-10-27", asOf: "2026-11-25" });
});

test("new research uses the saved comparison and its observed coverage", () => {
  const draft = comparisonResearch({ snapshotId: "snapshot-123", comparison: result });
  expect(draft).toMatchObject({
    symbol: "600519.SH",
    mode: "tushare",
    date: "2025-10-13",
    comparisonId: "snapshot-123",
  });
  expect(draft.question).toContain("801120.SI");
  expect(draft.question).toContain("000300.SH");
  expect(draft.question).toContain("2025-10-09");
});

test("visible evidence includes percentage point spreads and accessible raw data with explicit gaps", () => {
  const html = renderToStaticMarkup(<ComparisonResultView comparison={result} />);
  for (const text of [
    "Tushare",
    "2025-10-01",
    "2025-10-09",
    "801120.SI",
    "000300.SH",
    "食品饮料",
    "+1.00",
    "+2.00",
    "个百分点",
    "1.2",
    "缺失",
    "个股缺失一个交易日。",
    "<caption",
    'scope="row"',
    'scope="col"',
    'role="img"',
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("NaN");
});

test("industry history preserves an exclusive exit date and the query's as-of date", () => {
  const html = renderToStaticMarkup(
    <ComparisonResultView
      comparison={{
        ...result,
        industry: {
          ...result.industry,
          membershipSource: "index_member_all",
          periods: [
            { from: "2022-01-01", toExclusive: "2025-10-10" },
            { from: "2025-10-10", toExclusive: null },
          ],
        },
      }}
    />,
  );
  expect(html).toContain("index_member_all");
  expect(html).toContain("2025-10-10 起剔除");
  expect(html).toContain("截至 2025-10-13 仍有效");
});

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JudgmentTable } from "../src/ResearchComparison";

test("comparison preserves dated judgments, frozen versions and abstentions", () => {
  const left = {
    runId: "left",
    sessionId: "first",
    runNumber: 1,
    date: "2026-11-18",
    symbol: "601398.SH",
    mode: "tushare" as const,
    question: "当时的研究问题",
    report: { title: "初次判断", excerpt: "原始报价与信号 [1]", truncated: false, sources: ["[1] 工行日线"] },
    frameworks: [
      {
        instanceId: "inst",
        frameworkId: "chanlun",
        ruleVersion: "chan-strict",
        dataVersion: "prices",
        observationId: "frozen",
        asOf: "2026-11-18",
      },
    ],
    materials: [{ id: "skill-a", version: "v1" }],
    methods: [],
    signals: [],
    outcome: {
      reviewId: "review",
      kind: "loss",
      returnPct: -0.9189,
      asOf: "2026-12-02",
      recordedAt: "2026-12-04",
    },
  };
  const right = {
    ...left,
    runId: "right",
    question: "后续问题",
    date: "2026-12-02",
    report: null,
    materials: [{ id: "skill-a", version: "v2" }],
    outcome: { ...left.outcome, kind: "abstained", returnPct: null },
  };
  const html = renderToStaticMarkup(
    <JudgmentTable pair={{ left, right, knownAt: "2026-12-05T12:00:00Z" }} />,
  );
  for (const text of [
    "初次判断",
    "当时的研究问题",
    "后续问题",
    "两轮相同",
    "冻结观察原件",
    "与另一轮不同",
    "/first/runs/left/frameworks/inst",
    "该知识时点没有可读取的报告",
    "-0.9189%",
    "放弃交易",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain("实际收益率 0%");
  expect(html).not.toContain("task=right&amp;view=report");
});

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { ComparisonResult } from "../src/data/ashares/comparison.js";
import { comparisonTool } from "../src/tools/ashare-comparison.js";
import type { ComparisonSnapshot } from "../src/web/evidence.js";
import { runResearch } from "../src/web/research.js";

const pinned: ComparisonResult = {
  query: {
    mode: "offline",
    symbol: "600519.SH",
    asOf: "2026-11-20",
    from: "2026-11-16",
    benchmark: "000300.SH",
  },
  source: "Offline regression fixture",
  industry: {
    code: "801120.SI",
    name: "食品饮料",
    selection: "historical",
    membershipSource: "index_member_all",
    periods: [
      { from: "2025-01-15", toExclusive: "2026-11-19" },
      { from: "2026-11-19", toExclusive: null },
    ],
  },
  baseDate: "2026-11-16",
  endDate: "2026-11-20",
  points: [
    {
      date: "2026-11-16",
      stockClose: 100,
      adjFactor: 1,
      industryClose: 200,
      benchmarkClose: 400,
      stockPct: 0,
      industryPct: 0,
      benchmarkPct: 0,
    },
    {
      date: "2026-11-20",
      stockClose: 112,
      adjFactor: 1,
      industryClose: 212,
      benchmarkClose: 404,
      stockPct: 12,
      industryPct: 6,
      benchmarkPct: 1,
    },
  ],
  summary: { stockPct: 12, industryPct: 6, benchmarkPct: 1, excessIndustryPp: 6, excessBenchmarkPp: 11 },
  notes: ["合成样本；按共同交易日比较"],
};

test("attached comparison is the exact payload the agent cites and the viewer reopens", async () => {
  const captured: ComparisonSnapshot[] = [];
  const report = await runResearch(
    {
      mode: "offline",
      symbol: "600519.SH",
      date: "2026-11-20",
      question: "解释相对强弱",
      comparisonId: "pinned",
      comparison: pinned,
    },
    (_, __, ___, comparison) => {
      if (comparison) captured.push(comparison);
    },
  );
  assert.deepEqual(captured, [{ evidence: "e1", comparison: pinned }]);
  assert.match(report.sources[0] ?? "", /ashare_comparison.*Offline regression fixture/);
  assert.match(JSON.stringify(report.parts), /11\.00 个百分点/);
});

test("an offline research question can compare the sample without first attaching a snapshot", async () => {
  const evidence: ComparisonSnapshot[] = [];
  const report = await runResearch(
    { mode: "offline", symbol: "600519.SH", date: "2026-11-20", question: "贵州茅台跑赢行业和沪深300了吗？" },
    (_, __, ___, snapshot) => {
      if (snapshot) evidence.push(snapshot);
    },
  );
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]?.comparison.query.benchmark, "000300.SH");
  assert.equal(evidence[0]?.comparison.endDate, "2026-11-20");
  assert.match(report.sources[0] ?? "", /ashare_comparison/);
});

test("a bound task fails visibly on absent or mismatched evidence", async () => {
  const request = {
    mode: "offline" as const,
    symbol: "600519.SH",
    date: "2026-11-19",
    question: "估算相对涨幅",
    comparisonId: "pinned",
  };
  for (const input of [request, { ...request, comparison: pinned }]) {
    await assert.rejects(() => runResearch(input, () => {}), /快照缺失或与任务/);
  }
});

test("the comparison tool can query an unbound task but cannot change a bound benchmark", async () => {
  const base = { mode: "offline" as const, symbol: "600519.SH", date: "2026-11-20" };
  const context = { signal: new AbortController().signal };
  const tool = comparisonTool(base);
  const fresh = await tool.run({ from: "2026-11-16", benchmark: "000300.SH" }, context);
  assert.ok("payload" in fresh);
  assert.equal(fresh.payload.query.symbol, base.symbol);
  assert.equal(fresh.payload.points.length, 5);
  const locked = comparisonTool({ ...base, comparison: pinned });
  for (const choice of [{ benchmark: "000016.SH" }, { from: "2026-11-15" }, { industry: "801780.SI" }])
    await assert.rejects(() => locked.run(choice, context), /固定比较条件/);
  for (const choice of [
    {},
    { from: pinned.query.from, benchmark: pinned.query.benchmark, industry: pinned.industry.code },
  ]) {
    const saved = await locked.run(choice, context);
    assert.ok("payload" in saved);
    assert.equal(saved.payload, pinned);
  }
  const lines = tool.render?.(fresh.payload, { room: 4000, id: "e1" });
  assert.ok(lines?.some((line) => line.includes("2026-11-20")));
  assert.match(tool.label?.({}, fresh.payload) ?? "", /801120.SI/);
});

test("live model receives the saved comparison without a second provider data request", async () => {
  const originalFetch = globalThis.fetch;
  const env = {
    TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
    TRADINGAGENTS_BASE_URL: "http://localhost:19191/v1",
    TRADINGAGENTS_MODEL: "comparison-fixture",
    TUSHARE_TOKEN: "fixture-only",
    TUSHARE_BASE_URL: "http://localhost:19192",
  };
  const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
  let completeWithoutSource = false,
    modelCalls = 0;
  try {
    Object.assign(process.env, env);
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target === `${env.TRADINGAGENTS_BASE_URL}/models`)
        return Response.json({ data: [{ id: env.TRADINGAGENTS_MODEL, max_model_len: 64000 }] });
      assert.equal(target, `${env.TRADINGAGENTS_BASE_URL}/chat/completions`);
      const request = JSON.parse(String(init?.body));
      const first = modelCalls++ === 0;
      assert.match(JSON.stringify(request.messages), /11.00 个百分点/);
      assert.ok(
        request.tools.some((t: { function: { name: string } }) => t.function.name === "ashare_comparison"),
      );
      assert.ok(
        request.tools.some((t: { function: { name: string } }) => t.function.name === "ashare_market"),
      );
      const call = first && !completeWithoutSource;
      if (!first) assert.match(JSON.stringify(request.messages.at(-1)), /Offline regression fixture/);
      const delta = call
        ? {
            tool_calls: [
              {
                index: 0,
                id: "chosen",
                type: "function",
                function: { name: "ashare_comparison", arguments: "{}" },
              },
            ],
          }
        : { content: completeWithoutSource ? "没有引用" : "个股相对市场高 11 个百分点 [e1]。" };
      const frames = [
        { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
      ];
      return new Response(`${frames.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    const live = { ...pinned, query: { ...pinned.query, mode: "tushare" as const } };
    const input = {
      mode: "tushare" as const,
      symbol: live.query.symbol,
      date: live.query.asOf,
      question: "用所选快照比较",
      comparisonId: "pinned",
      comparison: live,
    };
    const saved: ComparisonSnapshot[] = [];
    const report = await runResearch(input, (_, __, ___, snap) => {
      if (snap) saved.push(snap);
    });
    assert.deepEqual(saved, [{ evidence: "e1", comparison: live }]);
    assert.match(report.sources[0] ?? "", /ashare_comparison/);
    modelCalls = 0;
    completeWithoutSource = true;
    await assert.rejects(() => runResearch(input, () => {}), /未引用/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, val] of before)
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
  }
});

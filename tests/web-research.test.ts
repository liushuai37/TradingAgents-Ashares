import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/config/index.js";
import { type EventEnvelope, parseEnvelope } from "../src/contracts/index.js";
import { DEFAULT_LIMITS } from "../src/contracts/limits.js";
import type { ResearchConfigSnapshot } from "../src/web/config-contract.js";
import type { PriceSeries } from "../src/web/evidence.js";
import { closeObservation, runResearch } from "../src/web/research.js";
import { runtimeSettings } from "../src/web/runtime-settings.js";
import { sessionHistory } from "../src/web/session-context.js";

test("a cockpit run cites its frozen coverage and account even when daily research data has changed", async () => {
  const id="1".repeat(64);
  const snapshot={id, asOf:"2026-12-02", mode:"offline" as const, knownAt:"2026-12-02T07:00:00Z",
    capturedAt:"2026-12-05T08:59:00Z", market:{indices:[],venues:[{venue:"ALL",quoted:1,up:0,down:1,amountYuan:850}]},
    account:{cash:9300.5,totalAssets:null}};
  const task={symbol:"A股市场", mode:"offline" as const, date:snapshot.asOf,question:"核对成交额和资产",cockpitSnapshotId:id,cockpitSnapshot:snapshot};
  const report=await runResearch(task,()=>{});
  assert.match(JSON.stringify(report.parts),/850 元/);
  assert.match(JSON.stringify(report.parts),/总资产 未取得/);
  assert.match(report.sources.join(" "),/read_cockpit_snapshot/);
  await assert.rejects(runResearch({...task,mode:"tushare"},()=>{}),/账户不符/);
});

test("frozen stock observations supply actual evidence to offline research", async () => {
  const id = "a".repeat(64);
  const row = { instanceId: id, stateId: "b".repeat(64), observationId: "c".repeat(64), frameworkId: "chanlun",
    symbol: "601398.SH", samplingPeriod: "1d", asOf: "2025-12-31", t0: "2006-10-27", dataVersion: "fixture",
    ruleVersion: "test", summary: { counts: {bars: 4642, centers: 0}, strokeStructureCounts: {centers: 23, moves: 4} } };
  const input = { symbol: row.symbol, date: "2026-01-01", question: "核对中枢层级", mode: "offline" as const,
    frameworkInstanceIds: [id], frameworkSnapshots: [row] };
  const report = await runResearch(input, () => {});
  assert.match(JSON.stringify(report.parts), /4642/);
  assert.match(JSON.stringify(report.parts), /按笔重叠另计中枢 23/);
  assert.match(report.sources.join(" "), /2025-12-31/);
  await assert.rejects(runResearch({...input, date: "2025-12-30"}, () => {}), /截止日/);
  await assert.rejects(runResearch({...input, workflowId: "price-review"}, () => {}), /快照绑定/);
});

test("session history keeps the last three eligible turns and removes old citation numbers", () => {
  const runs = ["2020-10-01", "2020-10-03", "2020-10-04", "2020-10-05", "2020-10-07", "2020-02-31"].map(
    (date, i) => ({ runId: String(i), date, question: `Q${i}`, answer: "Result [e1-e3; e7] [1, 2]." }),
  );
  const messages = sessionHistory({ sessionId: "s", runs }, "2020-10-05");
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant", "user", "assistant", "user", "assistant"],
  );
  const text = JSON.stringify(messages);
  assert.match(text, /Q1.*Q2.*Q3/);
  assert.doesNotMatch(text, /Q0|Q4|Q5|\[e1|\[1, 2\]/);
  assert.deepEqual(sessionHistory(undefined, "2020-10-05"), []);
});

test("close observation uses available endpoints and explains why a return may be unknown", () => {
  const dates = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"];
  const change = closeObservation(dates, [null, 80, 78, null]);
  assert.match(change, /2026-11-17.*2026-11-18.*-2.50%/);
  assert.doesNotMatch(change, /2026-11-16|2026-11-19/);
  assert.match(closeObservation(dates, [0, null, null, 2]), /为零/);
  assert.match(closeObservation(dates, [null, 80, null, null]), /仅 2026-11-17/);
  assert.match(closeObservation(dates, [null, null, null, null]), /没有有效收盘价/);
});

test("a historical Tushare turn uses its cutoff when the model omits end, and cites its daily response", async () => {
  const model = "test-research";
  const symbol = "600519.SH";
  const date = "2020-11-20";
  const dataURL = "http://localhost:19192";
  const modelURL = "http://localhost:19191/v1";
  const env = {
    TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
    TRADINGAGENTS_BASE_URL: modelURL,
    TRADINGAGENTS_MODEL: model,
    TUSHARE_BASE_URL: dataURL,
    TUSHARE_TOKEN: "test-only",
  };
  const originalValues = Object.keys(env).map((key) => [key, process.env[key]] as const);
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const dataMethods: string[] = [];
  let modelCalls = 0;
  let expectedModel = model;
  try {
    Object.assign(process.env, env);
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      urls.push(target);
      if (target === `${modelURL}/models`)
        return Response.json({ data: [{ id: expectedModel, max_model_len: 64000 }] });
      const body = JSON.parse(String(init?.body));
      if (target === dataURL) {
        dataMethods.push(body.api_name);
        assert.equal(body.params.ts_code, symbol);
        assert.match(body.params.start_date, /^202011/);
        assert.equal(body.params.end_date, "20201120");
        if (body.api_name === "adj_factor") {
          assert.equal(body.fields, "ts_code,trade_date,adj_factor");
          const items = expectedModel === model ? [] : [[symbol, "20201120", 2.5]];
          return Response.json({ code: 0, data: { fields: body.fields.split(","), items } });
        }
        assert.equal(body.api_name, "daily");
        return Response.json({
          code: 0,
          data: { fields: body.fields.split(","), items: [[symbol, "20201120", 20, 21, 19, 20.5, 4]] },
        });
      }
      assert.equal(target, `${modelURL}/chat/completions`);
      assert.equal(body.model, expectedModel);
      if (expectedModel !== model) assert.equal(body.max_tokens ?? body.max_completion_tokens, 1200);
      const askTool = ++modelCalls === 1;
      if (askTool) {
        const conversation = body.messages.filter(
          (message: { role: string }) => message.role !== "system" && message.role !== "developer",
        );
        if (expectedModel === model) {
          assert.equal(conversation.length, 1);
        } else {
          assert.deepEqual(
            conversation.map((message: { role: string }) => message.role),
            ["user", "assistant", "user"],
          );
          assert.match(JSON.stringify(conversation[0].content), /历史会话问题.*Show the closes\./);
          assert.match(JSON.stringify(conversation[1].content), /历史报告节选.*Close 20.5 CNY/);
          assert.match(JSON.stringify(conversation[2].content), /Verify the adjusted closes\./);
          assert.doesNotMatch(JSON.stringify(conversation), /future-only|e99|\[77\]|tool_call_id/);
        }
        const offered = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
        assert.ok(offered.includes("tushare_dataset"));
        assert.ok(!offered.includes("statements"));
      }
      if (!askTool) assert.match(JSON.stringify(body.messages), /20\.5/);
      const call = {
        index: 0,
        id: "daily",
        type: "function",
        function: { name: "price_history", arguments: JSON.stringify({ symbol, period: "5d" }) },
      };
      const delta = askTool ? { tool_calls: [call] } : { content: "# Test report\n\nClose 20.5 CNY [e1]." };
      const chunks = [
        { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: askTool ? "tool_calls" : "stop" }] },
      ];
      const stream = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
      return new Response(`${stream}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    };
    const events: EventEnvelope[] = [];
    const series: PriceSeries[] = [];
    const report = await runResearch(
      { mode: "tushare", symbol, date, question: "Show the closes." },
      (e, snapshot) => {
        assert.ok(parseEnvelope(e).ok);
        events.push(e);
        if (snapshot) series.push(snapshot);
      },
    );
    assert.deepEqual(series, [
      {
        evidence: "e1",
        source: "Tushare",
        symbol,
        asOf: date,
        currency: "CNY",
        priceBasis: "unadjusted",
        bars: [{ date, open: 20, high: 21, low: 19, close: 20.5, volume: 400 }],
      },
    ]);
    assert.deepEqual(dataMethods, ["daily", "adj_factor"]);
    assert.deepEqual(urls, [
      `${modelURL}/models`,
      `${modelURL}/chat/completions`,
      dataURL,
      dataURL,
      `${modelURL}/chat/completions`,
    ]);
    assert.equal(events.at(-1)?.event.type, "turn.completed");
    assert.equal(report.model, model);
    assert.match(report.sources[0] ?? "", /Tushare, as of 2020-11-20/);
    assert.equal(report.at, events.at(-1)?.ts);
    expectedModel = "research-alternate";
    modelCalls = 0;
    const config: ResearchConfigSnapshot = {
      source: "tushare",
      depth: "quick",
      modelProfile: `openai-compatible/${expectedModel}`,
      timezone: "Asia/Shanghai",
      engineVersion: "1.0.0",
      limits: {
        ...DEFAULT_LIMITS,
        question: { steps: 6 },
        output: { stepTokens: 1200, finalTokens: 1200 },
      },
    };
    const input = {
      mode: "tushare",
      symbol,
      date,
      question: "Verify the adjusted closes.",
      config,
      sessionContext: {
        sessionId: "s",
        runs: [
          { runId: "previous", date, question: "Show the closes.", answer: "Close 20.5 CNY [77] [e99]." },
          { runId: "later", date: "2020-11-21", question: "future-only", answer: "future-only" },
        ],
      },
    } as const;
    const alternateSeries: PriceSeries[] = [];
    const alternate = await runResearch(input, (_event, snapshot) => {
      if (snapshot) alternateSeries.push(snapshot);
    });
    assert.deepEqual(dataMethods, ["daily", "adj_factor", "daily", "adj_factor"]);
    assert.deepEqual(alternateSeries[0]?.bars, [{ ...series[0]!.bars[0], adjFactor: 2.5 }]);
    assert.equal(alternate.model, expectedModel);
    assert.equal(alternateSeries[0]?.evidence, "e1");
    assert.equal(alternate.title, "Test report");
    assert.match(alternate.question, /^Verify the adjusted closes\./);
    assert.doesNotMatch(alternate.question, /历史会话|Show the closes/);
    const before = urls.length;
    await assert.rejects(
      () => runResearch({ ...input, config: { ...config, modelBinding: "retired-route" } }, () => {}),
      /路由不匹配/,
    );
    assert.equal(urls.length, before);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of originalValues) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("runtime catalog exposes only approved model names and keeps destinations and credentials private", async () => {
  const env = {
    TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
    TRADINGAGENTS_BASE_URL: "https://model.invalid/api",
    TRADINGAGENTS_MODEL: "current",
    TRADINGAGENTS_MODEL_API_KEY: "fixture-model-token",
    TUSHARE_BASE_URL: "https://data.invalid/api",
    TUSHARE_TOKEN: "fixture-data-token",
    RESEARCH_MODEL_PROFILES: [
      "openai-compatible/alternate",
      "openai/absent-provider",
      "openai-compatible/fixture-data-token",
      "openai-compatible/https://different.invalid",
      "openai-compatible/fixture-model-token",
    ].join(","),
  };
  const runtime = runtimeSettings(await loadSettings(env), env);
  assert.deepEqual(runtime.profiles, ["openai-compatible/current", "openai-compatible/alternate"]);
  assert.equal(runtime.defaultProfile, runtime.profiles[0]);
  assert.match(runtime.sourceBinding, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(runtime), /https:\/\/|fixture-model-token|fixture-data-token/);
});

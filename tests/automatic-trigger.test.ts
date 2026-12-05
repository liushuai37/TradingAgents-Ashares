import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { type AutomaticTrigger } from "../src/tools/automatic-trigger.js";
import { runResearch, type ResearchInput } from "../src/web/research.js";
import { turtleEntry, turtleObservation } from "./fixtures/turtle-observation.js";
import { FRAMEWORK_SNAPSHOTS } from "../src/tools/framework-snapshots.js";

const stateId = "a".repeat(64),
  instanceId = "b".repeat(64),
  observationId = "c".repeat(64);
const day = "2026-12-02",
  knownAt = day + "T02:00:01.000012Z",
  symbol = "601398.SH";
function fixture(mode: "offline" | "tushare") {
  const row = {
    stateId,
    instanceId,
    observationId,
    frameworkId: "chanlun",
    symbol,
    samplingPeriod: "1m",
    asOf: day,
    t0: day,
    dataVersion: "revision-3",
    ruleVersion: "minute-test",
    consumedAt: knownAt,
    summary: { counts: { bars: 30, strokes: 2 } },
  };
  const trigger: AutomaticTrigger = {
    id: "d".repeat(64),
    ruleId: "10000000-0000-4000-a000-000000000001",
    mode,
    strategy: "工行短周期",
    signal: {
      eventId: "e".repeat(64),
      instanceId,
      symbol,
      tradeDate: day,
      kind: "strokes",
      operation: "confirmed",
      confirmedAt: day + "T01:59:00Z",
      knownAt,
      sourceRef: {
        stateId,
        dataVersion: row.dataVersion,
        objectId: "stroke:0936",
        generation: 1,
        eventSeq: 22,
      },
      historicalReplay: false,
      triggerEligible: true,
    },
    frameworks: [
      {
        instanceId,
        frameworkId: "chanlun",
        period: "1m",
        triggered: true,
        status: "captured",
        observationId,
      },
      {
        instanceId: "f".repeat(64),
        frameworkId: "chanlun",
        period: "1d",
        triggered: false,
        status: "missing",
      },
    ],
    dimensions: (["news", "announcements", "policy", "sentiment", "fundamentals", "funds"] as const).map(
      (d) => ({
        dimension: d,
        label: d,
        status: d === "funds" ? "captured" : "missing",
        sources:
          d === "funds"
            ? [
                {
                  runId: "earlier",
                  evidence: "e7",
                  source: "测试报告",
                  asOf: "2026-12-01",
                  summary: "个股资金净流入（万元）2.5",
                },
              ]
            : [],
      }),
    ),
  };
  return {
    mode,
    symbol,
    date: day,
    question: "按此时点研判",
    automaticEventId: trigger.id,
    automaticTrigger: trigger,
    frameworkInstanceIds: [instanceId],
    frameworkSnapshots: [row],
  } satisfies ResearchInput;
}

test("Turtle triggers use the frozen source method and preserve trade transitions without holdings", async () => {
  const task = fixture("offline");
  const { id, date } = turtleEntry;
  const row = turtleObservation;
  const trigger: AutomaticTrigger = {
    ...task.automaticTrigger,
    signal: {
      ...task.automaticTrigger.signal,
      instanceId: row.instanceId, kind: "turtleEntry", after: turtleEntry,
      knownAt: date+"T08:00:00Z", confirmedAt: date+"T07:00:00Z",
      sourceRef: { frameworkId: "turtle", stateId: row.stateId, dataVersion: row.dataVersion, objectId: id },
    },
    sourceObservationId: row.observationId,
    frameworks: [{ instanceId: row.instanceId, frameworkId: "turtle", period: "1d", triggered: true, status: "captured",
                   observationId: row.observationId }],
  };
  const materials = ["skill.turtle-trading", "tool.read_automatic_trigger", "tool.read_framework_snapshots"].map((id) => ({
    id, text: id, version: createHash("sha256").update(id).digest("hex"),
  }));
  const input = { ...task, automaticTrigger: trigger, frameworkInstanceIds: [row.instanceId], frameworkSnapshots: [row], materials };
  const report = await runResearch(input, () => {});
  const text = JSON.stringify(report.parts);
  for (const term of ["海龟入场", "假设单位", "21.05", "19.8", id]) assert.ok(text.includes(term), term);
  assert.equal(report.sources.length, 2);
  await assert.rejects(runResearch({ ...input, automaticTrigger: { ...trigger,
    signal: { ...trigger.signal, sourceRef: { ...trigger.signal.sourceRef, frameworkId: "chanlun" } } } }, () => {}));
  assert.equal(FRAMEWORK_SNAPSHOTS.safeParse({ frameworks: [{ ...row, summary: { counts: { bars: 2 } } }] }).success,false);
  assert.equal(FRAMEWORK_SNAPSHOTS.safeParse({ frameworks: [{ ...row, summary: { ...row.summary,
    events: [{ ...turtleEntry, date: "2026-12-03" }] } }] }).success,false);
});

test("automatic research pins the event and only acquired observations, including partial cross-framework coverage", async () => {
  const task = fixture("offline"),
    names: string[] = [],
    retained: string[] = [];
  const report = await runResearch(task, (e, _p, _d, _c, _m, extension) => {
    if (e.event.type === "tool.called") names.push(e.event.name);
    if (extension) retained.push(extension.tool);
  });
  assert.deepEqual(names.sort(), ["read_automatic_trigger", "read_framework_snapshots"]);
  assert.deepEqual(retained.sort(), names);
  assert.match(report.sources.join(" "), /read_automatic_trigger/);
  const body = JSON.stringify(report.parts);
  for (const item of [
    "新闻",
    "公告",
    "政策",
    "情绪",
    "基本面",
    "资金",
    "2.5",
    "万元",
    "30",
    "随同研究",
    "缺少观察",
  ])
    assert.ok(body.includes(item), item);
  await assert.rejects(
    runResearch({ ...task, date: "2026-12-03" }, () => {}),
    /不匹配/,
  );
  await assert.rejects(
    runResearch(
      {
        ...task,
        frameworkSnapshots: [{ ...task.frameworkSnapshots[0]!, consumedAt: day + "T02:00:01.000013Z" }],
      },
      () => {},
    ),
    /不匹配/,
  );
  await assert.rejects(
    runResearch({ ...task, marketId: "later" }, () => {}),
    /不匹配/,
  );
  await assert.rejects(
    runResearch({ ...task, automaticEventId: "e".repeat(64) }, () => {}),
    /不匹配/,
  );
  await assert.rejects(
    runResearch(
      {
        ...task,
        automaticTrigger: {
          ...task.automaticTrigger,
          dimensions: task.automaticTrigger.dimensions.map((d) => ({
            ...d,
            sources: d.sources.map((s) => ({ ...s, asOf: "2026-12-03" })),
          })),
        },
      },
      () => {},
    ),
    /不一致/,
  );
});

test("live adapter receives frozen facts and cannot query later daily data, external news or business MCP", async () => {
  const materials = ["reference.chanlun.frozen-observation", "tool.read_framework_snapshots", "tool.read_automatic_trigger"].map(
    (id) => {
      const text = id + "-自动研究固定资料";
      return { id, text, version: createHash("sha256").update(text).digest("hex") };
    },
  );
  const task = { ...fixture("tushare"), materials },
    base = "http://127.0.0.1:19191/v1",
    model = "test-automatic";
  const env = {
    TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
    TRADINGAGENTS_MODEL: model,
    TRADINGAGENTS_BASE_URL: base,
    TUSHARE_TOKEN: "local-fixture",
    RESEARCH_CONSOLE_URL: "http://127.0.0.1:19192",
    RESEARCH_RUN_ID: "current",
    RESEARCH_SESSION_ID: "session",
    RESEARCH_AS_OF: day,
  };
  const old = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const saved = globalThis.fetch;
  Object.assign(process.env, env);
  let unexpected = false,
    modelCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === base + "/models")
        return Response.json({ data: [{ id: model, max_model_len: 64000 }] });
      assert.equal(String(url), base + "/chat/completions");
      modelCalls++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tool_choice, "none");
      assert.deepEqual(body.tools.map((t: { function: { name: string } }) => t.function.name).sort(), [
        "read_automatic_trigger",
        "read_framework_snapshots",
      ]);
      const messages = JSON.stringify(body.messages);
      const system = body.messages.find((m: { role: string }) => ["system", "developer"].includes(m.role));
      assert.ok(JSON.stringify(system).includes("reference.chanlun.frozen-observation-自动研究固定资料"));
      assert.ok(!JSON.stringify(system).includes("skill.chan-theory-自动研究固定资料"));
      for (const tool of body.tools)
        assert.ok(tool.function.description.includes("tool." + tool.function.name + "-自动研究固定资料"));
      assert.match(messages, /stroke:0936/);
      assert.match(messages, /2.5/);
      const delta = unexpected
        ? {
            tool_calls: [
              {
                index: 0,
                id: "denied",
                type: "function",
                function: { name: "price_history", arguments: "{}" },
              },
            ],
          }
        : { content: "观察到笔收敛，资金证据来自上一交易日 [e1]，本轮分钟框架收录30根 [e2]。" };
      const wire =
        [
          { delta, finish_reason: null },
          { delta: {}, finish_reason: unexpected ? "tool_calls" : "stop" },
        ]
          .map((c) => "data: " + JSON.stringify({ choices: [{ index: 0, ...c }] }) + "\n\n")
          .join("") + "data: [DONE]\n\n";
      return new Response(wire, { headers: { "Content-Type": "text/event-stream" } });
    };
    const report = await runResearch(task, () => {});
    assert.match(JSON.stringify(report.parts), /触发时的证据/);
    assert.equal(report.sources.length, 2);
    unexpected = true;
    await assert.rejects(
      runResearch(task, () => {}),
      /报告步骤|tool choice was none/,
    );
    assert.equal(modelCalls, 2);
  } finally {
    globalThis.fetch = saved;
    for (const [k, v] of old)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});

test("a supervised automatic model can request a historical comparison after its frozen trigger evidence", async () => {
  const source = {
    sessionId: "prior-session",
    runId: "prior-run",
    date: "2026-11-27",
    symbol,
    mode: "tushare",
    createdAt: "2026-11-27T09:00:00Z",
    firstKnownAt: "2026-11-27T09:00:00Z",
    reportKnownAt: "2026-11-27T09:05:00Z",
    question: "核对先前日线判断",
    reportAvailable: true,
    frameworks: [],
    materials: [],
    methods: [],
    signals: [],
    outcome: null,
    facetCounts: { frameworks: 0, methods: 0, materials: 0, signals: 0 },
  };
  const historyCalls: string[] = [];
  const http = createServer((req, res) => {
    assert.equal(req.headers["x-research-run-lease"], "fixture-lease");
    const resource = req.url?.split("/").at(-1) ?? "";
    historyCalls.push(resource);
    res.end(
      JSON.stringify(
        resource === "search"
          ? { knownAt, offset: 0, items: [source], nextOffset: null }
          : {
              knownAt,
              runId: source.runId,
              sessionId: source.sessionId,
              reportExcerpt: "原会话已核验两笔成交",
              sources: [],
              nextOffset: null,
            },
      ),
    );
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const env = {
    TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
    TRADINGAGENTS_MODEL: "history-probe",
    TRADINGAGENTS_BASE_URL: origin + "/v1",
    TUSHARE_TOKEN: "local-fixture",
    RESEARCH_CONSOLE_URL: origin,
    RESEARCH_RUN_ID: "current",
    RESEARCH_SESSION_ID: "session",
    RESEARCH_AS_OF: day,
    RESEARCH_PROPOSAL_LEASE: "fixture-lease",
  };
  const old = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const saved = globalThis.fetch;
  Object.assign(process.env, env);
  let calls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === origin + "/v1/models")
        return Response.json({ data: [{ id: "history-probe", max_model_len: 64000 }] });
      assert.equal(String(url), origin + "/v1/chat/completions");
      const data = JSON.parse(String(init?.body));
      assert.deepEqual(data.tools.map((t: { function: { name: string } }) => t.function.name).sort(), [
        "read_automatic_trigger",
        "read_framework_snapshots",
        "read_research_history",
        "search_research_history",
      ]);
      const texts = JSON.stringify(data.messages);
      assert.match(texts, /stroke:0936/);
      const tool = ["search_research_history", "read_research_history"][calls];
      if (calls === 0) assert.doesNotMatch(texts, /原会话已核验两笔成交|prior-run/);
      if (calls === 1) assert.match(texts, /prior-run/);
      if (calls === 2) assert.match(texts, /原会话已核验两笔成交/);
      calls++;
      const delta = tool
        ? {
            tool_calls: [
              {
                index: 0,
                id: tool,
                type: "function",
                function: {
                  name: tool,
                  arguments: JSON.stringify(tool === "read_research_history" ? { runId: source.runId } : {}),
                },
              },
            ],
          }
        : { content: "此前研究在 2026-11-27 已核验两笔成交 [e4]。" };
      const wire =
        [
          { delta, finish_reason: null },
          { delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
        ]
          .map((c) => "data: " + JSON.stringify({ choices: [{ index: 0, ...c }] }) + "\n\n")
          .join("") + "data: [DONE]\n\n";
      return new Response(wire, { headers: { "Content-Type": "text/event-stream" } });
    };
    const report = await runResearch(fixture("tushare"), () => {});
    assert.equal(calls, 3);
    assert.deepEqual(historyCalls, ["search", "read"]);
    assert.equal(report.sources.length, 3);
    assert.match(JSON.stringify(report.parts), /原会话|两笔成交/);
    assert.match(JSON.stringify(report.parts), /触发时的证据/);
  } finally {
    globalThis.fetch = saved;
    for (const [k, v] of old) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

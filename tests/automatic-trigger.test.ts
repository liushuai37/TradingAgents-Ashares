import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { validateTrigger, type AutomaticTrigger } from "../src/tools/automatic-trigger.js";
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

test("frozen public announcements belong to the trigger stock and preserve original content and acquisition time", () => {
  const t = fixture("tushare").automaticTrigger;
  const announcements = t.dimensions.find(d => d.dimension === "announcements")!;
  const raw = { ts_code: symbol, ann_date: "20261202", name: null, rec_time: null,
    url: "https://example.test/disclosures/1", title: "受控会议公告" };
  const digest = createHash("sha256").update(JSON.stringify(raw, Object.keys(raw).sort())).digest("hex");
  const notice = { raw, dataVersion: observationId, availableAt: knownAt, checkedAt: knownAt };
  const src = { sourceKind: "announcement" as const, notice, source: "受控 anns_d", evidence: digest, asOf: day, summary: raw.title };
  announcements.sources = [src];
  announcements.status = "captured";
  validateTrigger(t);
  for (const override of [{ raw: { ...raw, title: "其后订正" } }, { raw: { ...raw, ts_code: "600000.SH" } },
    { checkedAt: day + "T02:00:01.000013Z" }]) {
    announcements.sources = [{ ...src, notice: { ...notice, ...override } }];
    assert.throws(() => validateTrigger(t));
  }
  announcements.sources = [src];
  assert.throws(() => validateTrigger({ ...t, mode: "offline" }));
});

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

test("a disclosure signal and its funds dimension cite the frozen stock observation and per-reason yuan amounts", async () => {
  const task = fixture("offline");
  const when = day + "T08:01:00.100005Z";
  const reason = { reason: "例示交易原因", buy: "120.00", sell: "20.00", net: "100.00",
    buyLeader: "示例席位", sellLeader: null, seatBuyPct: 75, seatSellPct: null };
  const listing = { id: "list-" + day, date: day, kind: "dragonListing", direction: "bullish",
    reasons: [reason], seatCoverage: "available" } as const;
  const row = { ...task.frameworkSnapshots[0]!, frameworkId: "dragon-tiger", samplingPeriod: "disclosure",
    availableAt: when, sourceRetrievedAt: day + "T08:00:00Z", ruleVersion: "dragon-tiger-disclosure/1",
    summary: { coverage: "listed", sessionCount: 1, listedDays: 1, lastListedDay: day,
      lastListedObservation: { ...listing, reasonCount: 1, streak: null, streakAtLeast: 1 } } };
  const trigger = { ...task.automaticTrigger, sourceObservationId: observationId,
    frameworks: [{ instanceId, frameworkId: row.frameworkId, period: "disclosure", triggered: true,
      status: "captured", observationId }],
    signal: { ...task.automaticTrigger.signal, kind: "dragonListing", after: listing, knownAt: when,
      confirmedAt: when, sourceRef: { stateId, dataVersion: row.dataVersion, objectId: listing.id,
        frameworkId: row.frameworkId, sourceRetrievedAt: row.sourceRetrievedAt } },
    dimensions: task.automaticTrigger.dimensions.map((d) => d.dimension !== "funds" ? d : { ...d,
      sources: [{ sourceKind: "framework", observationId, instanceId, evidence: observationId,
        source: "龙虎榜披露归档", asOf: day, summary: "榜单净买入 100.00 元" }] }) };
  const materials = ["skill.dragon-tiger", "tool.read_framework_snapshots", "tool.read_automatic_trigger"].map((id) =>
    ({ id, text: id, version: createHash("sha256").update(id).digest("hex") }));
  const meta = { ts_code: symbol, trade_date: "20261202", reason: reason.reason };
  const frozenDisclosure = { asOf:day, observationId, symbol, stateId, dataVersion:row.dataVersion,
    availableAt:when, sourceRetrievedAt:row.sourceRetrievedAt, raw:{symbol,source:"Tushare",asOf:day,
      tradingDays:[day], missingSeatDays:[], disclosures:[{...meta,net_amount:"100.00"}],
      seats:[{...meta,exalter:"示例席位",side:"0",buy:"90.00"},{...meta,exalter:"原始第二席",side:"0",buy:"30.00"}]} };
  const input = { ...task, automaticTrigger: trigger as AutomaticTrigger, frameworkSnapshots: [FRAMEWORK_SNAPSHOTS.parse({frameworks:[row]}).frameworks[0]!], frozenDisclosure, materials };
  let raw: unknown;
  const report = await runResearch(input, (_e,_p,_d,_c,_m,extension) => {
    if (extension?.tool === "read_frozen_dragon_disclosures") raw = extension.payload;
  });
  for (const term of ["100.00 元", "75.00%", "示例席位", "至少 1 日", "冻结观察"])
    assert.ok(JSON.stringify(report.parts).includes(term), term);
  for (const tool of ["read_automatic_trigger", "read_framework_snapshots","read_frozen_dragon_disclosures"])
    assert.ok(report.sources.some(r => r.includes(tool)),tool);
  assert.match(JSON.stringify(raw),/原始第二席/);
  const noOriginSelected = {...input,frameworkSnapshots:[],frameworkInstanceIds:[],
    automaticTrigger:{...input.automaticTrigger,frameworks:[{instanceId:"f".repeat(64),frameworkId:"chanlun",period:"1d",
      status:"missing" as const,triggered:false}]},materials:undefined};
  const sourceOnly = await runResearch(noOriginSelected, () => {});
  assert.match(sourceOnly.sources.join(" "),/read_frozen_dragon_disclosures/);
  await assert.rejects(runResearch({...input,frozenDisclosure:{...frozenDisclosure,availableAt:day+"T08:01:00.100006Z"}},()=>{}),/资料可见时间/);
  await assert.rejects(runResearch({...input,frozenDisclosure:undefined},()=>{}),/冻结龙虎榜原文/);
  await assert.rejects(runResearch({ ...input, automaticTrigger: { ...input.automaticTrigger,
    dimensions: input.automaticTrigger.dimensions.map((d) => ({ ...d, sources: d.sources.map((s) =>
      ({ ...s, observationId: "9".repeat(64) })) })) } }, () => {}), /不一致/);

  const base = "http://127.0.0.1:19191/v1", model = "frozen-dragon-probe";
  const env = { TRADINGAGENTS_HOME:resolve("tests/nonexistent-model-home"),TRADINGAGENTS_BASE_URL:base,
    TRADINGAGENTS_MODEL:model,TUSHARE_TOKEN:"fixture" };
  const original = Object.keys(env).map(k=>[k,process.env[k]] as const), originalFetch=globalThis.fetch;
  Object.assign(process.env,env);
  let calls = 0;
  try {
    globalThis.fetch = async(url,options) => {
      if (String(url) === base+"/models") return Response.json({data:[{id:model,max_model_len:64000}]});
      assert.equal(String(url),base+"/chat/completions");
      const body = JSON.parse(String(options?.body)), messages = JSON.stringify(body.messages);
      assert.match(messages,/原始第二席/);
      assert.match(messages,/30\.00/);
      assert.ok(body.tools.some((t:{function:{name:string}})=>t.function.name==="read_frozen_dragon_disclosures"));
      assert.ok(!body.tools.some((t:{function:{name:string}})=>t.function.name==="dragon_disclosures"));
      calls++;
      const wire = [{delta:{content:"披露显示原始第二席买入 30.00 元 [e3]。"},finish_reason:null},
        {delta:{},finish_reason:"stop"}].map(chunk=>"data: "+JSON.stringify({choices:[{index:0,...chunk}]})+"\n\n").join("")+"data: [DONE]\n\n";
      return new Response(wire,{headers:{"Content-Type":"text/event-stream"}});
    };
    const live = await runResearch({...input,mode:"tushare",automaticTrigger:{...input.automaticTrigger,mode:"tushare"}},()=>{});
    assert.match(JSON.stringify(live.parts),/原始第二席/);
    assert.equal(calls,1);
  } finally {
    globalThis.fetch=originalFetch;
    for(const [k,v] of original) if(v===undefined) delete process.env[k]; else process.env[k]=v;
  }
});

test("sector entries read the original cross-section, including a source outside the report attachments", async () => {
  const base = fixture("offline"), time = day+"T10:00:00.000001Z";
  const sectors = Array.from({length:31},(_,i)=>({code:`${801000+i}.SI`,name:i===30?"测试银行":`行业${i}`}));
  const industryCode = sectors[30]!.code, previous = "2026-12-01";
  const observation = {date:day,industryCodes:[industryCode],industryCode,industryName:"测试银行",rank:1,
    rankedCount:31,coverage:"complete" as const,inTopFive:true,industryPct:3,industryClose:181,
    benchmarkClose:101,benchmarkPct:1,relativePp:2,top:[30,29,28,27,26]};
  const sourceRef = {kind:"market" as const,receiptId:"original-source-receipt",dataVersion:"epoch:1"};
  const summary = {...observation,sessionCount:2,sectorCount:31 as const,benchmark:"000300.SH" as const,sourceRef};
  const header = {...base.frameworkSnapshots[0]!,frameworkId:"sector-rotation",samplingPeriod:"1d",
    asOf:day,t0:previous,summary,sourceRetrievedAt:time,availableAt:time,ruleVersion:"sw2021-l1-top5/1"};
  const raw = {...observation,pct:sectors.map((_,i)=>i/10),amount:sectors.map((_,i)=>200+i),
    close:sectors.map((_,i)=>151+i)};
  const frozenRotation = {stateId,observationId,symbol,dataVersion:header.dataVersion,source:"market-data-service",
    sourceRef,availableAt:time,sourceRetrievedAt:time,
    asOf:day,sectors,rows:[{...raw,date:previous,rank:31,top:[29,28,27,26,25],inTopFive:false,
      industryPct:-1,pct:[...raw.pct.slice(0,30),-1],benchmarkClose:100,benchmarkPct:null,relativePp:null},raw]};
  const fact = {id:"sectorTopEntry-"+industryCode+"-"+day,kind:"sectorTopEntry" as const,date:day,
    industryCode,industryName:"测试银行",direction:"bullish" as const,rank:1,previousRank:31,industryPct:3};
  const signal = {...base.automaticTrigger.signal,kind:fact.kind,before:null,after:fact,confirmedAt:time,knownAt:time,
    sourceRef:{frameworkId:"sector-rotation" as const,objectId:fact.id,stateId,dataVersion:header.dataVersion,sourceRetrievedAt:time}};
  const trigger:AutomaticTrigger = {...base.automaticTrigger,signal,sourceObservationId:observationId,
    frameworks:[{frameworkId:"sector-rotation",period:"1d",triggered:true,instanceId,observationId,status:"captured"}]};
  const input = {...base,automaticTrigger:trigger,frameworkInstanceIds:[instanceId],frameworkSnapshots:[header],frozenRotation};
  let rawRead:unknown;
  const report = await runResearch(input,(_e,_p,_d,_c,_m,ext)=>{if(ext?.tool==="read_frozen_sector_rotation") rawRead=ext.payload;});
  assert.match(JSON.stringify(report.parts),/行业相对沪深 300 为 2.00 个百分点/);
  assert.match(JSON.stringify(report.parts),/从第 31 到第 1/);
  assert.match(JSON.stringify(rawRead),/original-source-receipt/);
  assert.match(JSON.stringify(rawRead),/"amount":230/);
  const only = {...input,frameworkSnapshots:[],frameworkInstanceIds:[],
    automaticTrigger:{...trigger,frameworks:[base.automaticTrigger.frameworks[1]!]}};
  assert.match((await runResearch(only,()=>{})).sources.join(" "),/read_frozen_sector_rotation/);
  await assert.rejects(runResearch({...input,frozenRotation:{...frozenRotation,availableAt:day+"T10:00:00.000002Z"}},()=>{}),/知识时刻/);
  await assert.rejects(runResearch({...input,frozenRotation:{...frozenRotation,sourceRef:{...sourceRef,receiptId:"another-doc"}}},()=>{}),/来源回执/);
  await assert.rejects(runResearch({...only,frozenRotation:undefined},()=>{}),/冻结行情/);
  const manual = {...input,automaticEventId:undefined,automaticTrigger:undefined};
  assert.match((await runResearch(manual,()=>{})).sources.join(" "),/read_frozen_sector_rotation/);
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

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ExtensionSnapshot } from "../src/web/evidence.js";
import { openSessionMcp } from "../src/web/extensions/mcp.js";
import { runResearch } from "../src/web/research.js";

const script = fileURLToPath(new URL("../src/web/extensions/mcp-session-server.ts", import.meta.url));
const asOf = "2026-12-02";
const scope = { sessionId: "session-a", asOf };
const prefix = "/api/research/sessions/session-a/archive/run-now";

test("archive MCP pins its external scope, rejects later dates and bounds content", { timeout: 15_000 }, async () => {
  const requests: string[] = [];
  let triggerAnchor = "run-now";
  let materialRun = "run-now";
  let reviewRecorded = "2026-12-02T02:00:00Z";
  let riskCycle = "position-a";
  let correctedAt = "2026-12-02T02:59:00Z";
  let tradeStatus = "active";
  let draftedTrade = "fill-a";
  const correctedExecution = {date: asOf, time: "10:00", side: "buy", quantity: 200, price: "6.10", fees: "1.00"};
  const revision = "d".repeat(64);
  const material = {id:"skill.chan-theory",kind:"skill",label:"缠论方法",owner:"chan-theory",version:revision};
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(url.pathname + url.search);
    if (url.pathname === prefix) res.end(JSON.stringify({ ...scope, symbol: "601398.SH", runCount: 2 }));
    else if (url.pathname === `${prefix}/cockpit`) res.end(JSON.stringify({...scope,coverage:"unrecorded",observation:null}));
    else if (url.pathname === prefix + "/trades") res.end(JSON.stringify({...scope, symbol:"601398.SH",
      tradeId:url.searchParams.get("tradeId"), voidedCount:1,
      knownAt:"2026-12-02T03:00:00Z", scope:"session", nextOffset:null, items:[{...correctedExecution,
        status:tradeStatus, versionKnownAt:correctedAt,
        scope:"session", id:"fill-a", symbol:"601398.SH", strategy:"趋势", price:6.1, fees:1,
        actualAt:asOf+"T10:00:00+08:00", recordedAt:"2026-12-02T02:05:00Z", revision:2, correctedAt}]}));
    else if (url.pathname === prefix + "/proposals/correct_trade" && req.method === "POST" &&
        req.headers["x-research-run-lease"] === "test-fixture") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const proposal = JSON.parse(body);
        res.end(JSON.stringify({...scope, id:"trade-draft", runId:"run-now", operation:"correct_trade", status:"pending",
          payload:{...proposal, tradeId:draftedTrade, mode:"tushare", symbol:"601398.SH", replacement:proposal.replacement &&
            {...proposal.replacement, time:"10:00:00", price:"6.1", fees:"1", sessionId:scope.sessionId}},
          requestedAt:"2026-12-02T03:00:00Z", expiresAt:"2026-12-03T03:00:00Z", decidedAt:null, resultId:null}));
      });
    }
    else if (url.pathname === prefix + "/cycle") res.end(JSON.stringify({
      ...scope,anchorRunId:"run-now",knownAt:"2026-12-02T03:00:00Z",nextOffset:null,records:[{
        id:"decision-a",kind:"decision",recordedAt:reviewRecorded,action:"abstain",path:null,asOf:null,
        researchAsOf:"2026-11-20",note:"继续观察",
      }],
    }));
    else if (url.pathname === prefix + "/position-risk" && req.headers["x-research-run-lease"] === "test-fixture") {
      const at = "2026-12-02T02:01:00Z";
      const alert = {revision,cycleId:riskCycle,sessionId:scope.sessionId, checkedAt:at,state:"stop_loss",quantity:100,
        threshold:"8.75",alertId:"alert-a",reason:null,quote:{price:"8.7",date:asOf,kind:"minute",priceBasis:"unadjusted",
          currency:"CNY",source:"fixture",dataVersion:"fixture-1",quotedAt:at,availableAt:at}};
      res.end(JSON.stringify({...scope, anchorRunId:"run-now", knownAt:at, strategy:url.searchParams.get("strategy"),
        symbol:"601398.SH",mode:"tushare",positionVerified:true,quantity:100,cycleId:"position-a",revision,
        state:"stop_loss",stateReason:null,rule:{...alert,id:"rule-a",recordedAt:at,reason:"已确认",stopLoss:"8.75",takeProfit:null},
        lastEvaluation:alert,history:[{...alert,type:"alert",id:"alert-a",recordedAt:at}],nextOffset:null}));
    }
    else if (url.pathname === prefix+"/proposals/set_take_profit" && req.method === "POST" &&
      req.headers["x-research-run-lease"] === "test-fixture") res.end(JSON.stringify({
        ...scope,id:"profit-draft",runId:"run-now",operation:"set_take_profit",status:"pending",requestedAt:"2026-12-02T02:02:00Z",
        expiresAt:"2026-12-03T02:02:00Z",decidedAt:null,resultId:null,
      }));
    else if (url.pathname === prefix + "/cycle/proposals/record_review" && req.method === "POST" &&
      req.headers["x-research-run-lease"] === "test-fixture") res.end(JSON.stringify({
      ...scope,id:"review-proposal",runId:"run-now",operation:"record_review",status:"pending",
      requestedAt:"2026-12-02T04:00:00Z",expiresAt:"2026-12-03T04:00:00Z",decidedAt:null,resultId:null,
    }));
    else if (url.pathname === `${prefix}/trigger`) res.end(JSON.stringify({
      ...scope, anchorRunId:triggerAnchor, coverage:"unrecorded", trigger:null,
    }));
    else if (url.pathname === prefix + "/materials") res.end(JSON.stringify({
      ...scope, anchorRunId:"run-now",targetRunId:materialRun,date:asOf,coverage:"captured",materials:[material],
      materialId:url.searchParams.get("materialId"),text:url.searchParams.has("materialId") ? "已冻结原文" : null,nextOffset:null,
    }));
    else if (url.pathname === prefix + "/material-proposals" && req.method === "POST" &&
      req.headers["x-research-run-lease"] === "test-fixture") res.end(JSON.stringify({
      ...scope,runId:"run-now",id:"edit-1",materialId:material.id,baseVersion:revision,reason:"改正说明",
      status:"pending",requestedAt:"2026-12-02T03:00:00Z",decidedAt:null,resultVersion:null,
    }));
    else if (url.pathname === `${prefix}/history`) {
      res.end(
        JSON.stringify({
          ...scope,
          runs: [{ runId: "r1", date: asOf, question: "观察收盘价", status: "succeeded" }],
          nextOffset: 1,
        }),
      );
    } else if (url.pathname === `${prefix}/runs/r1/report`) {
      res.end(JSON.stringify({ ...scope, runId: "r1", date: asOf, items: ['"报告片段"'], nextOffset: null }));
    } else if (url.pathname === `${prefix}/runs/r1/evidence`) {
      res.end(
        JSON.stringify({
          ...scope,
          sessionId: "session-b",
          runId: "r1",
          date: asOf,
          items: ["private"],
          nextOffset: null,
        }),
      );
    } else if (url.pathname === `${prefix}/runs/large/evidence`) {
      res.end(
        JSON.stringify({
          ...scope,
          runId: "large",
          date: asOf,
          items: ["a".repeat(66000)],
          nextOffset: null,
        }),
      );
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    RESEARCH_CONSOLE_URL: `http://127.0.0.1:${address.port}`,
    RESEARCH_SESSION_ID: scope.sessionId,
    RESEARCH_AS_OF: asOf,
    RESEARCH_RUN_ID: "run-now",
    TRADINGAGENTS_MODEL: "archive-test",
    TRADINGAGENTS_BASE_URL: "http://127.0.0.1:19191/v1",
    TRADINGAGENTS_HOME: fileURLToPath(new URL("./nonexistent-model-home", import.meta.url)),
    TUSHARE_TOKEN: "local-test",
  };
  const client = new Client({ name: "archive-test", version: "1" });
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", script],
        env,
      }),
    );
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "query_account_assets",
      "query_automatic_trigger",
      "query_cockpit_snapshot",
      "query_cycle_records",
      "query_evidence",
      "query_monitor_status",
      "query_positions",
      "query_reports",
      "query_session",
      "query_session_history",
      "query_skill",
      "query_trades",
    ]);
    assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint && tool.outputSchema));
    assert.equal((await call("query_session", {})).structuredContent?.runCount, 2);
    assert.equal((await call("query_cockpit_snapshot", {})).structuredContent?.coverage, "unrecorded");
    const tradePage = (await call("query_trades", {})).structuredContent;
    assert.deepEqual((tradePage?.items as { revision: number }[]).map(row => row.revision), [2]);
    tradeStatus = "voided";
    assert.equal((await call("query_trades", {})).isError, true);
    assert.equal((await call("query_trades", {includeVoided:true})).structuredContent?.voidedCount, 1);
    assert.equal((await call("query_trades", {tradeId:"fill-a"})).structuredContent?.tradeId, "fill-a");
    assert.equal((await call("query_trades", {tradeId:"different-fill"})).isError, true);
    tradeStatus = "active";
    correctedAt = "2026-12-02T03:00:00.000001Z";
    assert.equal((await call("query_trades", {})).isError, true);
    assert.equal((await call("query_cycle_records", {})).structuredContent?.anchorRunId,"run-now");
    reviewRecorded="2026-12-02T03:00:01Z";
    assert.equal((await call("query_cycle_records", {})).isError,true);
    assert.equal((await call("query_skill", {materialId:material.id})).structuredContent?.text,"已冻结原文");
    materialRun = "another-run";
    assert.equal((await call("query_skill", {})).isError,true);
    materialRun = "run-now";
    assert.equal((await call("query_automatic_trigger", {})).structuredContent?.coverage, "unrecorded");
    triggerAnchor = "different-run";
    assert.equal((await call("query_automatic_trigger", {})).isError,true);
    triggerAnchor = "run-now";
    assert.equal((await call("query_automatic_trigger", {asOf:"2026-12-01"})).isError,true);
    assert.equal(
      (await call("query_session_history", { offset: 0, limit: 1 })).structuredContent?.nextOffset,
      1,
    );
    assert.deepEqual((await call("query_reports", { runId: "r1" })).structuredContent?.items, ['"报告片段"']);
    const requested = requests.length;
    for (const input of [{ sessionId: "session-b" }, { anchor: "r2" }, { asOf: "2026-12-03" }]) {
      assert.equal((await call("query_session", input)).isError, true);
    }
    assert.equal((await call("query_reports", { runId: "../outside" })).isError, true);
    assert.equal(requests.length, requested);
    for (const runId of ["r1", "large", "external"]) {
      const rejected = await call("query_evidence", { runId });
      assert.equal(rejected.isError, true);
      assert.doesNotMatch(JSON.stringify(rejected), /private/);
    }
    assert.ok(requests.every((url) => url.startsWith(prefix) && url.includes(`asOf=${asOf}`)));

    const saved = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    try {
      assert.throws(() => openSessionMcp("2026-11-30"), /授权日期/);
      const connection = await openSessionMcp(asOf);
      assert.ok(connection);
      try {
        const query = connection.tools.find((tool) => tool.name === "query_session_history");
        assert.ok(query && query.kind === "data");
        const answer = await query.run({ limit: 1 }, { signal: new AbortController().signal });
        assert.equal(answer.provenance.source, "MCP:research-session-archive");
      } finally {
        await connection.close();
      }
      const originalLease = process.env.RESEARCH_PROPOSAL_LEASE;
      try {
        process.env.RESEARCH_PROPOSAL_LEASE = "test-fixture";
        const supervised = await openSessionMcp(asOf);
        assert.ok(supervised);
        try {
          const ctx = {signal:new AbortController().signal};
          const rule = supervised.tools.find(t => t.name === "query_position_risk");
          const profit = supervised.tools.find(t => t.name === "set_take_profit");
          const loss = supervised.tools.find(t => t.name === "set_stop_loss");
          assert.ok(rule?.parallelSafe && profit && !profit.parallelSafe && loss && !loss.parallelSafe);
          const seen = await rule.run({strategy:"趋势"},ctx);
          assert.match(JSON.stringify(seen.payload), /alert-a/);
          riskCycle = "other-cycle";
          await assert.rejects(rule.run({strategy:"趋势"},ctx));
          riskCycle = "position-a";
          const submitted = await profit.run({strategy:"趋势",price:null,expectedRevision:revision,reason:"用户申请撤销止盈"},ctx);
          assert.equal(submitted.provenance.source,"MCP:position-risk-proposal");
          assert.match(JSON.stringify(submitted.payload), /pending/);
          const baselineCalls=requests.length;
          await assert.rejects(loss.run({strategy:"趋势",price:"8.75",expectedRevision:revision,reason:"复核",symbol:"600519.SH"},ctx));
          await assert.rejects(rule.run({strategy:"趋势",asOf:"2026-12-03"},ctx));
          assert.equal(requests.length,baselineCalls);
          const drafts = supervised.tools.filter((tool) => tool.name.startsWith("record_"));
          assert.deepEqual(drafts.map((tool) => tool.name).sort(), ["record_cash_flow", "record_decision", "record_distribution", "record_review", "record_trade"]);
          const cycle = drafts.find(t => t.name === "record_review")!;
          const savedCycle = await cycle.run({decisionId:"decision-a",asOf,followupRunId:"run-now",summary:"复核原判断",
            issues:{algorithm:"一致",rule:"待增加样本",analysis:"有引用",execution:"放弃交易"}},
            {signal:new AbortController().signal});
          assert.equal(savedCycle.provenance.source,"MCP:cycle-proposal");
          assert.equal((savedCycle.payload as {status:string}).status,"pending");
          const correct = supervised.tools.find(tool => tool.name === "correct_trade");
          assert.ok(correct && !correct.parallelSafe);
          const args = {tradeId:"fill-a", expectedRevision:2, reason:"核对券商交割单", replacement:correctedExecution};
          const changed = await correct.run(args, ctx);
          assert.equal(changed.provenance.source, "MCP:ledger-proposal");
          assert.equal((changed.payload as {status:string}).status, "pending");
          assert.equal("payload" in (changed.payload as object), false);
          assert.equal((await correct.run({...args, replacement:null}, ctx)).provenance.source, "MCP:ledger-proposal");
          const callsBefore = requests.length;
          await assert.rejects(correct.run({...args, replacement:{...correctedExecution, date:"2026-12-03"}}, ctx));
          await assert.rejects(correct.run({...args, replacement:{...correctedExecution, sessionId:"another-session"}}, ctx));
          await assert.rejects(correct.run({...args, expectedRevision:0}, ctx));
          assert.equal(requests.length, callsBefore);
          draftedTrade = "someone-elses-fill";
          await assert.rejects(correct.run(args, ctx));
          assert.ok(drafts.every((tool) => !tool.parallelSafe));
          const edit = supervised.tools.find(t => t.name === "update_skill_text");
          assert.ok(edit && !edit.parallelSafe);
          const receipt = await edit.run({materialId:material.id,baseVersion:revision,content:"改后说明",reason:"改正说明"},
            {signal:new AbortController().signal});
          assert.equal((receipt.payload as {status:string}).status,"pending");
          assert.ok(supervised.tools.every((tool) => !tool.name.includes("confirm")));
        } finally {
          await supervised.close();
        }
      } finally {
        if (originalLease === undefined) delete process.env.RESEARCH_PROPOSAL_LEASE;
        else process.env.RESEARCH_PROPOSAL_LEASE = originalLease;
      }
      // Exercise the normal model-facing entry and confirm the resulting Run retains the historical lookup.
      const originalFetch = globalThis.fetch;
      let calls = 0;
      try {
        globalThis.fetch = async (input, init) => {
          if (String(input) === `${env.TRADINGAGENTS_BASE_URL}/models`)
            return Response.json({ data: [{ id: env.TRADINGAGENTS_MODEL, max_model_len: 64000 }] });
          assert.equal(String(input), `${env.TRADINGAGENTS_BASE_URL}/chat/completions`);
          const request = JSON.parse(String(init?.body));
          const first = ++calls === 1;
          if (first) {
            const offered = request.tools.map((t: { function: { name: string } }) => t.function.name);
            assert.ok(tools.every((t) => offered.includes(t.name)));
          } else assert.match(JSON.stringify(request.messages), /报告片段/);
          const delta = first
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: "lookup",
                    type: "function",
                    function: { name: "query_reports", arguments: JSON.stringify({ runId: "r1" }) },
                  },
                ],
              }
            : { content: "# 历史报告复核\n\n已获取首轮报告 [e1]。" };
          const chunks = [
            { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] },
          ];
          return new Response(
            `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
            { headers: { "Content-Type": "text/event-stream" } },
          );
        };
        const retained: ExtensionSnapshot[] = [];
        const report = await runResearch(
          { mode: "tushare", symbol: "601398.SH", date: asOf, question: "复核首轮报告" },
          (_event, _s, _t, _c, _m, extension) => {
            if (extension) retained.push(extension);
          },
        );
        assert.equal(calls, 2);
        assert.deepEqual(
          retained.map((entry) => [entry.tool, entry.evidence, entry.source]),
          [["query_reports", "e1", "MCP:research-session-archive"]],
        );
        assert.equal(report.title, "历史报告复核");
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    await client.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

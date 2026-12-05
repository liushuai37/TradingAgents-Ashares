import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { turtleObservation, turtleEntry } from "./fixtures/turtle-observation.js";

test("framework MCP calls preserve the selected stock, state, and as-of day", async () => {
  const requests: string[] = [];
  const id = "a".repeat(64);
  const asOf = "2026-12-02";
  const http = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    requests.push(url.pathname + url.search);
    if (url.pathname === `/api/research/frameworks/turtle/states/${turtleObservation.stateId}`) {
      res.end(JSON.stringify(turtleObservation));
    } else if (url.pathname === `/api/research/frameworks/turtle/states/${turtleObservation.stateId}/events`) {
      res.end(JSON.stringify({ stateId:turtleObservation.stateId, asOf, events:[{ day:asOf, events:[turtleEntry] }], nextAfter:null }));
    } else if (url.pathname.endsWith("/states")) {
      res.end(JSON.stringify({ states: [{ stateId: id, symbol: "601398.SH", t0: "2006-10-27",
        asOf, dataVersion: "frozen-data", ruleVersion: "test-rule" }] }));
    } else if (url.pathname.endsWith("/events")) {
      res.end(JSON.stringify({ stateId: id, asOf, events: [{ day: asOf }], nextAfter: null }));
    } else if (url.pathname.endsWith("/audit")) {
      res.end(JSON.stringify({ stateId: id, asOf, symbol: "601398.SH", t0: "2006-10-27",
        dataVersion: "frozen-data", ruleVersion: "test-rule", auditVersion: "v1",
        layers: [{layer:"strokes", comparison:"paired"}] }));
    } else if (url.pathname === `/api/research/backtests/${id}/summary`) {
      res.end(JSON.stringify({resultId:id,runId:id,symbol:"601398.SH",from:asOf,to:asOf,observedThrough:asOf,horizon:5,
        version:"test",ruleVersion:"test",dataVersion:id,availability:"historical-reconstruction",audit:[],
        counts:{observed:0,pending:1,missing:0},meanAdjustedReturnPct:null,
        retrievedAt:"2026-12-03T03:00:00Z",recordedAt:"2026-12-04T08:00:00.000010Z"}));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "framework-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", fileURLToPath(new URL("../src/web/extensions/mcp-framework-server.ts", import.meta.url))],
    env: { RESEARCH_CONSOLE_URL: `http://127.0.0.1:${address.port}` },
  });
  try {
    await client.connect(transport);
    const catalog = await client.listTools();
    assert.ok(catalog.tools.some((tool) => tool.name === "query_framework_audit"));
    assert.ok(catalog.tools.every((tool) => tool.annotations?.readOnlyHint && tool.outputSchema));
    const list = await client.callTool({ name: "list_framework_states",
      arguments: { framework: "chanlun", symbol: "601398.SH" } });
    assert.equal(list.isError, undefined);
    const events = await client.callTool({ name: "query_framework_events",
      arguments: { framework: "chanlun", stateId: id, asOf, after: "2026-12-01", limit: 5 } });
    assert.deepEqual(events.structuredContent, { stateId: id, asOf, events: [{ day: asOf }], nextAfter: null });
    const audit = await client.callTool({ name: "query_framework_audit", arguments: { stateId: id, asOf, limit: 1 } });
    assert.equal(audit.structuredContent?.auditVersion, "v1");
    assert.deepEqual(requests, [
      "/api/research/frameworks/chanlun/states?symbol=601398.SH",
      `/api/research/frameworks/chanlun/states/${id}/events?asOf=2026-12-02&after=2026-12-01&limit=5`,
      `/api/research/frameworks/chanlun/states/${id}/audit?asOf=2026-12-02&limit=1`,
    ]);
    const missing = await client.callTool({ name: "query_framework_state",
      arguments: { framework: "chanlun", stateId: id, asOf } });
    assert.equal(missing.isError, true);
    const scope = { framework:"turtle", stateId:turtleObservation.stateId, asOf };
    const turtle = await client.callTool({ name:"query_framework_state", arguments:scope });
    assert.deepEqual(turtle.structuredContent?.summary,turtleObservation.summary);
    const transitions = await client.callTool({ name:"query_framework_events", arguments:scope });
    assert.deepEqual(transitions.structuredContent?.events,[{day:asOf,events:[turtleEntry]}]);
    for (const name of ["query_framework_state","query_framework_events"])
      assert.equal((await client.callTool({ name, arguments:{...scope, asOf:"2026-12-01"} })).isError,true);
    const query = (knownAt:string) => client.callTool({name:"query_archive_backtest",arguments:{resultId:id,asOf,knownAt}});
    assert.equal((await query("2026-12-04T08:00:00.000020Z")).structuredContent?.resultId,id);
    assert.equal((await query("2026-12-04T08:00:00.000003Z")).isError,true);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

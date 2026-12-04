import assert from "node:assert/strict";
import { test } from "node:test";
import { lastReport } from "../src/cli/report/report.js";
import { emptyTranscript, reduceTranscript } from "../src/cli/transcript-state.js";
import type { Event, ModelChunk, ModelClient } from "../src/contracts/index.js";
import { Engine } from "../src/engine/engine.js";
import { EvidenceStore } from "../src/tools/evidence-store.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { TUSHARE_TABLE, tushareDatasetTool } from "../src/tools/tushare-dataset.js";

test("the research loop cites Tushare tables and distinguishes an empty table from a refused request", async () => {
  const day = "2020-11-20";
  const symbol = "000001.SZ";
  const table = tushareDatasetTool(symbol, day, {
    token: "test-only",
    baseUrl: "https://example.invalid/tushare/sdk",
    fetch: async (url, init) => {
      assert.equal(String(url), "https://example.invalid/tushare/sdk");
      const { api_name, params, fields: requested } = JSON.parse(String(init?.body));
      assert.equal(api_name, "daily_basic");
      assert.equal(params.end_date, "20201120");
      assert.equal(params.start_date, "20201101");
      if (params.ts_code === "600001.SH") return Response.json({ code: 403, msg: "denied" });
      const fields: string[] = requested.split(",");
      const values: Record<string, string | number> = { ts_code: symbol, trade_date: "20201118", pe: 12.34 };
      const items = params.ts_code === symbol ? [fields.map((field) => values[field] ?? null)] : [];
      return Response.json({ code: 0, data: { fields, items } });
    },
  });
  assert.equal(table.input.safeParse({ dataset: "unknown_api" }).success, false);
  assert.equal(table.input.safeParse({ dataset: "daily_basic", asOf: "2030-01-01" }).success, false);
  const client: ModelClient = {
    model: "fixture",
    async *stream(request): AsyncGenerator<ModelChunk> {
      const last = request.messages.at(-1);
      const usage = { inputTokens: 0, outputTokens: 0 };
      if (last?.role !== "tool") {
        for (const [callId, stock] of [
          ["match", ""],
          ["empty", "600002.SH"],
          ["denied", "600001.SH"],
        ] as const) {
          yield {
            type: "tool-call",
            name: table.name,
            callId,
            args: { dataset: "daily_basic", from: "2020-11-01", ...(stock ? { symbol: stock } : {}) },
          };
        }
        yield { type: "finish", reason: "tool-calls", usage };
        return;
      }
      const match = last.results.find((result) => result.callId === "match");
      const empty = last.results.find((result) => result.callId === "empty");
      const denied = last.results.find((result) => result.callId === "denied");
      assert.match(match?.output ?? "", /12\.34/);
      assert.match(empty?.output ?? "", /返回 0 行/);
      assert.ok(denied?.isError);
      assert.equal(denied.evidence, undefined);
      yield {
        type: "text",
        text: `市盈率为 12.34 [${match?.evidence}]。另一查询返回零行 [${empty?.evidence}]。`,
      };
      yield { type: "finish", reason: "stop", usage };
    },
  };
  const evidence = new EvidenceStore();
  const engine = new Engine({
    client,
    evidence,
    version: "1.0.0",
    registry: new ToolRegistry([table]),
    main: { name: "main", system: "查询估值与证据", tools: [table.name], caps: { steps: 2 } },
  });
  const turn = engine.ask("核对估值");
  const events: Event[] = [];
  let transcript = emptyTranscript;
  for await (const envelope of turn.events) {
    events.push(envelope.event);
    transcript = reduceTranscript(transcript, envelope);
  }
  assert.equal((await turn.outcome).status, "completed");
  assert.equal(events.filter((event) => event.type === "tool.completed").length, 2);
  assert.ok(events.some((event) => event.type === "tool.failed"));
  const positive = evidence.of(turn.id).find((record) => record.call === "match");
  assert.ok(positive);
  const data = TUSHARE_TABLE.parse(positive.payload);
  assert.equal(data.symbol, symbol);
  assert.equal(data.rows[0]?.[data.fields.indexOf("pe")], 12.34);
  assert.equal(positive.provenance.as_of, day);
  const report = lastReport(transcript.done, {
    session: engine.session,
    model: engine.model,
    version: "1.0.0",
  });
  assert.equal(report?.sources.length, 2);
  assert.match(report?.sources[0] ?? "", /Tushare/);
});

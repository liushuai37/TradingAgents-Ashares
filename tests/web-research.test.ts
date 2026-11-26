import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { type EventEnvelope, parseEnvelope } from "../src/contracts/index.js";
import type { PriceSeries } from "../src/web/evidence.js";
import { closeObservation, runResearch } from "../src/web/research.js";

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
  let modelCalls = 0;
  try {
    Object.assign(process.env, env);
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      urls.push(target);
      if (target === `${modelURL}/models`)
        return Response.json({ data: [{ id: model, max_model_len: 64000 }] });
      const body = JSON.parse(String(init?.body));
      if (target === dataURL) {
        assert.equal(body.api_name, "daily");
        assert.equal(body.params.ts_code, symbol);
        assert.match(body.params.start_date, /^202011/);
        assert.equal(body.params.end_date, "20201120");
        return Response.json({
          code: 0,
          data: { fields: body.fields.split(","), items: [[symbol, "20201120", 20, 21, 19, 20.5, 4]] },
        });
      }
      assert.equal(target, `${modelURL}/chat/completions`);
      const askTool = ++modelCalls === 1;
      if (askTool) {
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
    assert.deepEqual(urls, [
      `${modelURL}/models`,
      `${modelURL}/chat/completions`,
      dataURL,
      `${modelURL}/chat/completions`,
    ]);
    assert.equal(events.at(-1)?.event.type, "turn.completed");
    assert.equal(report.model, model);
    assert.match(report.sources[0] ?? "", /Tushare, as of 2020-11-20/);
    assert.equal(report.at, events.at(-1)?.ts);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of originalValues) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { type MarketKind, queryMarket } from "../src/data/ashares/market.js";

const dates = { from: "2026-11-16", asOf: "2026-11-20" };
const source = "市场快照协议测试";
const model = "market-fixture";

function streamReply(call: boolean, answer: string) {
  const delta = call
    ? {
        tool_calls: [
          {
            index: 0,
            id: "market-snapshot",
            type: "function",
            function: { name: "ashare_market", arguments: "{}" },
          },
        ],
      }
    : { content: answer };
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
  ];
  const stream = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
  return new Response(`${stream}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

// Each case exercises a real worker with its own model endpoint, environment and stream.
// The only configured Tushare destination is this same test server, so a re-fetch is visible.
async function runPinned(kind: MarketKind, answer: string) {
  const original = await queryMarket(kind, { mode: "offline", ...dates });
  original.data.query.mode = "tushare";
  original.data.source = source;
  const calls: string[] = [];
  const messages: { role: string; content: string }[][] = [];
  let offered: string[] = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (path === "/v1/models") return Response.json({ data: [{ id: model, max_model_len: 64000 }] });
      if (path !== "/v1/chat/completions") return new Response(null, { status: 403 });
      const body = await req.json();
      offered = body.tools.map((t: { function: { name: string } }) => t.function.name);
      messages.push(body.messages);
      return streamReply(messages.length === 1, answer);
    },
  });
  try {
    const env: Record<string, string> = {};
    for (const key of ["SystemRoot", "PATH", "TEMP", "TMP"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    const baseUrl = gateway.url.origin;
    const input = {
      mode: "tushare",
      date: dates.asOf,
      symbol: "A股市场",
      question: "解释所选市场观测并引用",
      marketId: "pinned",
      market: original,
    };
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/web/worker.ts"], {
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...env,
        TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
        TRADINGAGENTS_MODEL: model,
        TRADINGAGENTS_BASE_URL: `${baseUrl}/v1`,
        TUSHARE_BASE_URL: `${baseUrl}/data`,
        TUSHARE_TOKEN: "fixture",
      },
      timeout: 10000,
    });
    const [exit, output] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const frames = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toEqual(["/v1/models", "/v1/chat/completions", "/v1/chat/completions"]);
    expect(offered).toContain("ashare_market");
    expect(messages[0]?.some((m) => m.role === "user" && m.content.includes("ashare_market({})"))).toBe(true);
    const observation = messages[1]?.findLast((m) => m.role === "tool")?.content;
    expect(observation).toContain(source);
    expect(observation).toContain(dates.asOf);
    expect(observation).toContain(kind === "breadth" ? "80.00%" : "前五");
    const evidence = frames.find((f) => f.market);
    expect(evidence?.event.event).toMatchObject({ type: "tool.completed", evidence: "e1" });
    expect(evidence?.market).toEqual({ evidence: "e1", market: original });
    return { exit, frames };
  } finally {
    await gateway.stop(true);
  }
}

for (const kind of ["breadth", "rotation"] as const) {
  test(`live research cites the stored ${kind} payload in its final report`, async () => {
    const { exit, frames } = await runPinned(kind, "观测数据可查 [e1]。");
    expect(exit).toBe(0);
    const done = frames.find((f) => f.event?.event.type === "turn.completed");
    expect(done?.event.event.sources).toMatchObject([{ id: "e1", tool: "ashare_market" }]);
    expect(frames.at(-1)?.report.sources[0]).toContain(source);
  }, 15000);
}

for (const [label, answer] of [
  ["absent", "观测数据可查。"],
  ["unknown", "观测数据可查 [e99]。"],
] as const) {
  test(`live research rejects an ${label} citation even after using the market tool`, async () => {
    const { exit, frames } = await runPinned("breadth", answer);
    expect(exit).toBe(1);
    expect(frames.at(-1)?.error).toBe("模型报告未引用用户选定的市场快照。");
    expect(frames.some((f) => f.report)).toBe(false);
  }, 15000);
}

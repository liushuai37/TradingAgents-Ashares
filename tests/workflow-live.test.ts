import { expect, test } from "bun:test";
import { resolve } from "node:path";

const model = "review-fixture";

for (const answer of ["checked", "uncited", "unexpected-call", "invented"]) {
  test(`live price review enforces tool order and report citations (${answer})`, async () => {
    const calls: string[] = [];
    const reasoning: string[] = [];
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/models") return Response.json({ data: [{ id: model, max_model_len: 64000 }] });
        const body = await req.json();
        if (path === "/data") {
          calls.push(body.api_name);
          const date = "20261120",
            symbol = "600519.SH";
          expect(body.params.end_date).toBe(date);
          const fields = body.fields.split(",");
          const row = {
            ts_code: symbol,
            trade_date: date,
            open: 100,
            high: 108,
            low: 99,
            close: 105,
            vol: 200,
            adj_factor: 1,
          };
          return Response.json({
            code: 0,
            data: { fields, items: [fields.map((k: keyof typeof row) => row[k])] },
          });
        }
        if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
        calls.push("model");
        reasoning.push(
          body.messages
            .filter((m: { role: string }) => m.role === "tool")
            .map((m: { content: string }) => m.content)
            .join("\n"),
        );
        expect(body.tool_choice).toBe("none");
        const bad = answer === "unexpected-call";
        const delta = bad
          ? {
              tool_calls: [
                { index: 0, id: "forbidden", type: "function", function: { name: "extra", arguments: "{}" } },
              ],
            }
          : {
              content:
                answer === "uncited"
                  ? "仅核对原始记录 [e2]。"
                  : `依据清单 [e1]、原始记录 [e2] 和复核结果 [e3]。${answer === "invented" ? "不存在 [e99]。" : ""}`,
            };
        const wire =
          [
            { delta: { role: "assistant", ...delta }, finish_reason: null },
            { delta: {}, finish_reason: bad ? "tool_calls" : "stop" },
          ]
            .map((c) => "data: " + JSON.stringify({ choices: [{ index: 0, ...c }] }) + "\n\n")
            .join("") + "data: [DONE]\n\n";
        return new Response(wire, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    try {
      const base = gateway.url.origin;
      const env = Object.fromEntries(
        ["SystemRoot", "PATH", "TEMP", "TMP"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])),
      );
      const child = Bun.spawn([process.execPath, "--no-env-file", "src/web/worker.ts"], {
        timeout: 15000,
        env: {
          ...env,
          TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
          TRADINGAGENTS_MODEL: model,
          TRADINGAGENTS_BASE_URL: base + "/v1",
          TUSHARE_BASE_URL: base + "/data",
          TUSHARE_TOKEN: "fixture",
        },
        stdin: new Blob([
          JSON.stringify({
            workflowId: "price-review",
            symbol: "600519.SH",
            mode: "tushare",
            date: "2026-11-20",
            question: "核对收盘依据。",
          }),
        ]),
        stdout: "pipe",
        stderr: "ignore",
      });
      const [exit, raw] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      const frames = raw
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      expect(calls).toEqual(["daily", "adj_factor", "model"]);
      expect(reasoning[0]).toContain("105");
      expect(
        frames.flatMap((f) => (f.event?.event.type === "tool.called" ? [f.event.event.name] : [])),
      ).toEqual(["mcp_price_method", "price_history", "audit_price_series"]);
      if (answer === "checked") {
        expect(exit).toBe(0);
        expect(frames.at(-1).report.sources).toHaveLength(3);
      } else {
        expect(exit).toBe(1);
        expect(frames.some((f) => f.report)).toBe(false);
        expect(frames.some((f) => f.event?.event.type === "turn.completed")).toBe(false);
        expect(frames.at(-1).error).toMatch(/证据|报告步骤|tool choice was none/);
      }
    } finally {
      await gateway.stop(true);
    }
  }, 20000);
}

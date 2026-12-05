import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { resolveRunMaterials, type FrozenMaterial } from "../src/extensions/research-materials.js";
import type { ResearchInput } from "../src/web/research.js";

const basic = {
  symbol: "601398.SH",
  date: "2026-12-02",
  mode: "tushare",
  question: "复核本轮工行证据",
} as const;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function edition(ids: string[], tag: string): FrozenMaterial[] {
  return ids.map((id) => {
    const text = `冻结正文-${id}-版${tag}\n精确保留第二行。`;
    return { id, text, version: digest(text) };
  });
}
const review = [
  "skill.price-evidence-review",
  "reference.price-evidence-review.coverage",
  "tool.mcp_price_method",
  "tool.price_history",
  "tool.audit_price_series",
];

test("an out-of-scope, duplicate, missing or damaged material prevents the worker from using the attachment", () => {
  const task = { ...basic, workflowId: "price-review" };
  const entries = edition(review, "A");
  expect(resolveRunMaterials(task)).toBeUndefined();
  for (const materials of [
    entries.slice(1),
    [...entries.slice(1), entries[1]!],
    [...entries.slice(1), ...edition(["tool.read_automatic_trigger"], "A")],
    [{ ...entries[0]!, text: "修改后的文字" }, ...entries.slice(1)],
  ])
    expect(() => resolveRunMaterials({ ...task, materials })).toThrow();
});

test("normal worker wires pinned methods, references and descriptions into actual local model requests", async () => {
  type Spec = { function: { name: string; description: string; parameters: unknown } };
  const packets: { system: string; tools: Spec[] }[] = [];
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/v1/models")
        return Response.json({ data: [{ id: "material-reader", max_model_len: 64000 }] });
      const body = await req.json();
      if (path === "/prices") {
        const fields = body.fields.split(",");
        const row: Record<string, unknown> = {
          ts_code: basic.symbol,
          trade_date: "20261202",
          open: 9,
          high: 9.15,
          low: 8.95,
          close: 9.1,
          vol: 100,
          adj_factor: 1,
        };
        return Response.json({ code: 0, data: { fields, items: [fields.map((key: string) => row[key])] } });
      }
      if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
      const system = body.messages
        .filter((m: { role: string }) => m.role === "system" || m.role === "developer")
        .map((m: { content: string }) => m.content)
        .join("\n");
      packets.push({ system, tools: body.tools });
      const manual = system.includes("冻结正文-skill.chan-theory");
      const hasEvidence = body.messages.some((m: { role: string }) => m.role === "tool");
      const call = manual && !hasEvidence;
      const delta = call
        ? {
            tool_calls: [
              {
                index: 0,
                id: "read",
                type: "function",
                function: { name: "read_framework_snapshots", arguments: "{}" },
              },
            ],
          }
        : { content: manual ? "工行的分钟记录已核对 [e1]。" : "已复核方法 [e1]、行情 [e2] 和结论 [e3]。" };
      const wire =
        [
          { delta, finish_reason: null },
          { delta: {}, finish_reason: call ? "tool_calls" : "stop" },
        ]
          .map((c) => "data: " + JSON.stringify({ choices: [{ index: 0, ...c }] }) + "\n\n")
          .join("") + "data: [DONE]\n\n";
      return new Response(wire, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  async function worker(input: ResearchInput) {
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/web/worker.ts"], {
      timeout: 15000,
      env: {
        ...Object.fromEntries(
          ["SystemRoot", "PATH", "TEMP", "TMP"].flatMap((k) =>
            process.env[k] ? [[k, process.env[k]!]] : [],
          ),
        ),
        TRADINGAGENTS_MODEL: "material-reader",
        TRADINGAGENTS_HOME: resolve("tests/nonexistent-model-home"),
        TRADINGAGENTS_BASE_URL: local.url.origin + "/v1",
        TUSHARE_BASE_URL: local.url.origin + "/prices",
        TUSHARE_TOKEN: "local-fixture",
      },
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "ignore",
    });
    const [code, raw] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const last = JSON.parse(raw.trim().split("\n").at(-1)!);
    expect(last.error).toBeUndefined();
    expect(code).toBe(0);
    expect(last.report.sources.length).toBeGreaterThan(0);
  }
  try {
    const a = { ...basic, workflowId: "price-review", materials: edition(review, "A") };
    const b = { ...a, materials: edition(review, "B") };
    await Promise.all([worker(a), worker(b)]);
    await worker(a);
    expect(packets).toHaveLength(3);
    const ordered = [...packets];
    expect(ordered.filter((p) => p.system.includes("冻结正文-skill.price-evidence-review-版A"))).toHaveLength(
      2,
    );
    for (const packet of ordered) {
      const tag = packet.system.includes("冻结正文-skill.price-evidence-review-版A") ? "A" : "B";
      expect(packet.system).toContain("冻结正文-reference.price-evidence-review.coverage-版" + tag);
      expect(packet.tools.map((t) => t.function.name).sort()).toEqual([
        "audit_price_series",
        "mcp_price_method",
        "price_history",
      ]);
      for (const { function: f } of packet.tools) {
        expect(f.description).toContain(`冻结正文-tool.${f.name}-版${tag}\n精确保留第二行。`);
        expect(f.parameters).toEqual(
          ordered[0]!.tools.find((t) => t.function.name === f.name)!.function.parameters,
        );
      }
    }
    const instanceId = "a".repeat(64);
    const priceInstanceId = "d".repeat(64);
    await worker({
      ...basic,
      frameworkInstanceIds: [instanceId, priceInstanceId],
      frameworkSnapshots: [
        {
          frameworkId: "chanlun",
          instanceId,
          observationId: "b".repeat(64),
          stateId: "c".repeat(64),
          symbol: basic.symbol,
          samplingPeriod: "1m",
          t0: basic.date,
          asOf: basic.date,
          ruleVersion: "frozen-test",
          dataVersion: "price-test",
          summary: { counts: { bars: 120 } },
        },
        {
          frameworkId: "price-evidence",
          instanceId: priceInstanceId,
          observationId: "e".repeat(64),
          stateId: "f".repeat(64),
          symbol: basic.symbol,
          samplingPeriod: "1d",
          asOf: basic.date,
          t0: "2006-10-27",
          ruleVersion: "price-evidence/1",
          dataVersion: "price-test",
          summary: {
            counts: { bars: 5 },
            observations: 5,
            missingCloses: 0,
            first: { date: "2026-11-26", close: 9 },
            last: { date: basic.date, close: 9.1 },
            changePct: 1.1111,
            priceBasis: "unadjusted",
            currency: "CNY",
            complete: true,
            priceSource: "local-fixture",
            methodId: "price-evidence-review",
            methodVersion: "1.0.0",
            suspendedSessions: [],
            missingSessions: [],
            windowStart: "2026-11-26",
            windowEnd: basic.date,
          },
        },
      ],
      materials: edition(
        [
          "tool.price_history",
          "tool.quote",
          "tool.ashare_market",
          "tool.ashare_comparison",
          "tool.tushare_dataset",
          "tool.read_framework_snapshots",
          "skill.chan-theory",
          "skill.price-evidence-review",
          "reference.price-evidence-review.coverage",
        ],
        "C",
      ),
    });
    expect(packets.length).toBeGreaterThan(3);
    const manual = packets[3]!;
    expect(manual.system).toContain("冻结正文-skill.chan-theory-版C");
    expect(manual.system).toContain("冻结正文-skill.price-evidence-review-版C");
    expect(manual.system).toContain("冻结正文-reference.price-evidence-review.coverage-版C");
    expect(
      manual.tools.find((t) => t.function.name === "read_framework_snapshots")?.function.description,
    ).toContain("冻结正文-tool.read_framework_snapshots-版C");
  } finally {
    await local.stop(true);
  }
}, 45000);

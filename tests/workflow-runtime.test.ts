import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import type { EventEnvelope } from "../src/contracts/index.js";
import { aShareProviders } from "../src/data/ashares/provider.js";
import { Engine } from "../src/engine/engine.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { defineTool } from "../src/tools/tool.js";
import type { ExtensionSnapshot } from "../src/web/evidence.js";
import { researchExtensions, runResearch } from "../src/web/research.js";

const task = {
  mode: "offline" as const,
  symbol: "600519.SH",
  date: "2026-11-20",
  question: "复核区间行情证据。",
  workflowId: "price-review",
};
test("price review executes the configured method, data and review nodes on the real registry", async () => {
  const events: EventEnvelope[] = [];
  const extensions: ExtensionSnapshot[] = [];
  const report = await runResearch(task, (event, _s, _t, _c, _m, ext) => {
    events.push(event);
    if (ext) extensions.push(ext);
  });
  assert.deepEqual(
    events.flatMap(({ event }) => (event.type === "tool.called" ? [event.name] : [])),
    ["mcp_price_method", "price_history", "audit_price_series"],
  );
  assert.match(report.sources.join(" "), /audit_price_series/);
  assert.match(report.sources.join(" "), /price_history/);
  assert.match(JSON.stringify(report.parts), /3\.96/);
  assert.deepEqual(extensions.find((e) => e.tool === "audit_price_series")?.inputs.sort(), ["e1", "e2"]);
});
test("workflow scope, pinned attachments and unavailable versions fail before gathering data", async () => {
  for (const input of [
    { ...task, workflowId: "missing" },
    { ...task, symbol: "A股市场" },
    { ...task, comparisonId: "abc" },
    { ...task, config: { workflow: { id: "price-review", version: "0.0.1" } } },
  ]) {
    await assert.rejects(() =>
      runResearch(input as typeof task, () => assert.fail("preflight emitted an engine event")),
    );
  }
  await assert.rejects(
    () =>
      runResearch(
        { ...task, config: { source: "tushare", limits: { question: { steps: 3 } } } } as typeof task,
        () => assert.fail("low budget reached engine"),
      ),
    /至少需要 4 步/,
  );
});
test("trusted workflow, role, vendor, local tool and hooks execute on the regular research entry point", async () => {
  const catalog = researchExtensions();
  assert.throws(() => catalog.vendors.register("offline", () => ({})), /已注册/);
  const lifecycle: string[] = [];
  catalog.vendors.register("fixture", (asOf) => {
    lifecycle.push("vendor");
    return aShareProviders("offline", asOf);
  });
  catalog.bindVendor("offline", "fixture");
  catalog.roles.register("extra", () => ({
    ...catalog.roles.resolve("ashare_analyst")(),
    name: "extra",
    tools: ["fixture_check"],
  }));
  let decline = false;
  const base = catalog.workflows.resolve("general").descriptor;
  catalog.register({
    descriptor: { ...base, id: "registered", roles: ["extra"], tools: ["fixture_check"] },
    prepare: async ({ evidence, roles }, wf) => {
      const role = roles.resolve(wf.roles[0]!)();
      const echo = defineTool({
        name: "fixture_check",
        description: "Registered during setup",
        kind: "data",
        parallelSafe: true,
        input: z.object({}),
        output: z.object({ value: z.number() }),
        async run() {
          return { payload: { value: 42 }, provenance: { source: "test" } };
        },
      });
      const engine = new Engine({
        registry: new ToolRegistry([echo]),
        evidence,
        version: "1",
        main: { name: role.name, system: "test", tools: role.tools, caps: { steps: 2 } },
        client: {
          model: "test",
          async *stream(req) {
            const result = req.messages.at(-1);
            if (result?.role === "tool")
              yield { type: "text", text: `Observed 42 [${result.results[0]?.evidence}].` };
            else yield { type: "tool-call", callId: "registered", name: echo.name, args: {} };
            yield {
              type: "finish",
              reason: result?.role === "tool" ? "stop" : "tool-calls",
              usage: { inputTokens: 0, outputTokens: 0 },
            };
          },
        },
      });
      return {
        engine,
        retainedTools: [echo.name],
        close: async () => {
          lifecycle.push("close");
        },
      };
    },
    hooks: () => [
      {
        before() {
          lifecycle.push("before");
        },
        accept() {
          lifecycle.push("accept");
          if (decline) throw Error("校验拦截");
        },
        failed() {
          lifecycle.push("failed");
        },
      },
    ],
  });
  const input = { ...task, workflowId: "registered" };
  const retained: ExtensionSnapshot[] = [];
  const report = await runResearch(
    input,
    (_e, _s, _t, _c, _m, ext) => {
      if (ext) retained.push(ext);
    },
    undefined,
    catalog,
  );
  assert.match(report.sources.join(" "), /fixture_check/);
  assert.deepEqual(retained[0]?.payload, { value: 42 });
  assert.deepEqual(lifecycle, ["before", "vendor", "accept", "close"]);
  lifecycle.length = 0;
  decline = true;
  await assert.rejects(() => runResearch(input, () => {}, undefined, catalog), /校验拦截/);
  assert.deepEqual(lifecycle, ["before", "vendor", "accept", "failed", "close"]);
});

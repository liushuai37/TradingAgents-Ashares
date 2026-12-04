import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry } from "../src/tools/registry.js";
import { openResearchMcp } from "../src/web/extensions/mcp.js";

test("a real local MCP method is discovered and called through a native registry", async () => {
  const session = await openResearchMcp();
  try {
    const registry = new ToolRegistry(session.tools);
    const [spec] = registry.specs(["mcp_price_method"]);
    assert.equal(spec?.inputSchema.type, "object");
    const tool = registry.list()[0];
    assert.ok(tool?.kind === "data");
    const ctx = { signal: new AbortController().signal };
    const results = await Promise.all([tool.run({}, ctx), tool.run({}, ctx)]);
    assert.deepEqual(results[0], results[1]);
    assert.ok(tool.output?.safeParse(results[0].payload).success);
    assert.deepEqual(results[0].provenance.source, "MCP:price-method");
    assert.equal((results[0].payload as { methodId: string }).methodId, "price-evidence-review");
    assert.equal(tool.input.safeParse({ symbol: "unexpected" }).success, false);
  } finally {
    await Promise.all([session.close(), session.close()]);
  }
  const [closedTool] = session.tools;
  assert.ok(closedTool);
  await assert.rejects(() => closedTool.run({}, { signal: new AbortController().signal }));
});

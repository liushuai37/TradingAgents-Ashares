import { test } from "bun:test";
import assert from "node:assert/strict";
import { workflowCatalog } from "../src/extensions/registry.js";
import type { ExtensionSnapshot } from "../src/web/evidence.js";
import { runResearch } from "../src/web/research.js";

for (const id of ["leader-stock", "limit-sentiment", "sector-rotation"]) {
  test(id + " runs to a report with frozen observations and linked source evidence", async () => {
    const descriptor = workflowCatalog.workflows.find((item) => item.id === id);
    assert.ok(descriptor);
    const saved: ExtensionSnapshot[] = [];
    const input = {
      mode: "offline" as const,
      symbol: id === "sector-rotation" ? "A股市场" : "600519.SH",
      date: "2026-11-20",
      question: "根据当时可观察数据解释研究结果",
      workflowId: id,
    };
    const report = await runResearch(input, (_e, _p, _t, _c, _m, x) => {
      if (x) saved.push(x);
    });
    const result = saved.find((item) => item.tool === "evaluate_market_method");
    assert.ok(result);
    const value = result.payload as {
      observations: { date: string; detail: string }[];
      version: string;
      method: string;
      coverage: string;
    };
    assert.equal(value.method, id);
    assert.equal(value.version, descriptor.version);
    assert.ok(
      value.observations.length &&
        value.observations.every((r) => r.date <= input.date && r.detail.length > 0),
    );
    assert.ok(value.coverage.length && result.inputs.length >= 1);
    assert.ok(report.sources.some((s) => s.includes("evaluate_market_method")));
  });
}
test("sector rotation rejects a stock as its market universe", async () => {
  await assert.rejects(
    () =>
      runResearch(
        {
          mode: "offline",
          symbol: "600519.SH",
          date: "2026-11-20",
          question: "研究",
          workflowId: "sector-rotation",
        },
        () => {},
      ),
    /市场范围|全市场|A 股市场/,
  );
});

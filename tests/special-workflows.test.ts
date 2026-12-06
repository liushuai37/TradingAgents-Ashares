import { expect, test } from "bun:test";
import type { ExtensionSnapshot, PriceSeries } from "../src/web/evidence.js";
import { runResearch } from "../src/web/research.js";

test("specialist refuses to invent evidence when its selected source has no prices", async () => {
  const events: string[] = [];
  await expect(
    runResearch(
      {
        workflowId: "dragon-tiger",
        mode: "offline",
        date: "2026-11-20",
        symbol: "000001.SZ",
        question: "核对历史披露",
      },
      (frame) => events.push(frame.event.type),
    ),
  ).rejects.toThrow(/price_history/);
  expect(events).not.toContain("turn.completed");
});

for (const [id, compute] of [
  ["chan-theory", "analyze_chan"],
  ["dragon-tiger", "analyze_dragon"],
] as const) {
  test(id + " saves raw evidence and computes only what was observable by the cutoff", async () => {
    const retained: ExtensionSnapshot[] = [];
    const prices: PriceSeries[] = [];
    const report = await runResearch(
      {
        workflowId: id,
        mode: "offline",
        date: "2026-11-20",
        symbol: "600519.SH",
        question: "请解释这段行情。",
      },
      (_event, price, _t, _c, _m, ext) => {
        if (price) prices.push(price);
        if (ext) retained.push(ext);
      },
    );
    expect(prices[0]?.bars.length).toBeGreaterThan(20);
    expect(prices[0]?.source).toMatch(/synthetic/i);
    expect(prices[0]?.bars.at(-1)?.date).toBe("2026-11-20");
    const result = retained.find((item) => item.tool === compute)!;
    expect(result.inputs).toContain(prices[0]!.evidence);
    expect(result.payload).toMatchObject({ asOf: "2026-11-20", symbol: "600519.SH" });
    expect(report.sources.length).toBe(id === "chan-theory" ? 4 : 3);
    if (id === "chan-theory") {
      expect(result.payload).toMatchObject({
        version: "2.0.0",
        details: {
          rule_version: "chan-l0-strict/1+chan-centers-v2+chan-stroke-centers/1",
          snapshot: { evidence_ids: [prices[0]!.evidence], bar_count: prices[0]!.bars.length },
        },
      });
      expect(retained.map((r) => r.tool)).toEqual([
        "analyze_chan",
        "get_chanlun_evidence",
        "get_chanlun_theory",
      ]);
    }
    if (id === "dragon-tiger") {
      const raw = retained.find((item) => item.tool === "dragon_disclosures")!;
      expect(result.inputs).toContain(raw.evidence);
      expect(raw.payload).toMatchObject({ symbol: "600519.SH" });
    }
  });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { queryMarket } from "../src/data/ashares/market.js";
import { marketTool } from "../src/tools/ashare-market.js";
import { runResearch } from "../src/web/research.js";

const query = { mode: "offline" as const, from: "2026-11-16", asOf: "2026-11-20" };
const ctx = { signal: new AbortController().signal };

for (const [kind, question] of [
  ["rotation", "本周行业轮动情况如何？"],
  ["breadth", "哪天上涨家数多？"],
] as const) {
  test(`unbound ${kind} research uses the market tool and cites the retained data`, async () => {
    const original = await queryMarket(kind, query);
    const saved = [];
    const report = await runResearch(
      { mode: "offline", date: query.asOf, symbol: "A股市场", question },
      (_event, _series, _table, _comparison, item) => {
        if (item) saved.push(item);
      },
    );
    assert.deepEqual(saved, [{ evidence: "e1", market: original }]);
    assert.match(report.sources[0] ?? "", /ashare_market/);
    const tool = marketTool({ date: query.asOf, mode: "offline", market: original });
    const same = await tool.run({}, ctx);
    assert.deepEqual(same.payload, original);
    assert.match(tool.render?.(same.payload, { room: 6000, id: "e1" }).join("\n") ?? "", /2026-11-19/);
    await assert.rejects(() => tool.run({ kind: kind === "breadth" ? "rotation" : "breadth" }, ctx), /固定/);
    await assert.rejects(() => tool.run({ from: "2026-11-17" }, ctx), /固定/);
  });
}

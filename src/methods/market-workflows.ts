import { z } from "zod";
import { addDays } from "../contracts/dates.js";
import type { ToolOutcome } from "../contracts/index.js";
import { COMPARISON } from "../data/ashares/comparison-contract.js";
import { MARKET } from "../data/ashares/market.js";
import { route } from "../data/router.js";
import { orderedWorkflow, type RemoteReview } from "../extensions/ordered-workflow.js";
import type { Workflow, WorkflowContext } from "../extensions/registry.js";
import { comparisonTool } from "../tools/ashare-comparison.js";
import { marketTool } from "../tools/ashare-market.js";
import { BARS, priceHistoryTool } from "../tools/price-history.js";
import { defineTool, ToolRefusalError } from "../tools/tool.js";
import { boardTapeTool } from "./board-tape.js";
import {
  BOARD_TAPE,
  boardDays,
  leadingStock,
  MARKET_METHOD,
  type MarketMethod,
  marketResult,
  rotationDays,
} from "./market-observations.js";

const sourceNames = {
  "leader-stock": ["price_history", "ashare_comparison"],
  "limit-sentiment": ["price_history", "ashare_market", "board_event_tape"],
  "sector-rotation": ["ashare_market"],
} as const;
const coverage = {
  "leader-stock":
    "相对涨幅以区间共同基日为基准，成交量采用当日实际记录。这里只观察指定个股与行业和市场的表现，同行个股排名与政策催化仍待单独核对。",
  "limit-sentiment":
    "个股采用日终涨跌停及炸板清单，Tushare 自 2020 年起统计且不含 ST。市场情绪按上涨占比 ≥60% 或 ≤40% 分档。空榜、停牌与盘中委托成交不能相互推定。",
  "sector-rotation":
    "按共同覆盖的申万一级行业比较相邻交易日前五，替换 ≥60% 记作切换，≤20% 记作延续。各日只使用当日及更早行情。",
};
const invalidation = {
  "leader-stock": "后续观察不再同时领先行业和市场，或缺少成交量时，解除领先观察。",
  "limit-sentiment": "榜单为当日收盘观察；下一交易日重新核对。",
  "sector-rotation": "下个交易日按新截面重新核对，排名覆盖不足时暂停判定。",
};
function calculateTool(ctx: WorkflowContext, method: MarketMethod["method"]) {
  return defineTool({
    name: "evaluate_market_method",
    kind: "compute",
    parallelSafe: true,
    description: "依据本次任务已采集的原始证据计算逐日专项观察、确认日期和失效条件。",
    input: z.strictObject({ ids: z.array(z.string()).min(1).max(3) }),
    output: MARKET_METHOD,
    async run({ ids }, { evidence }) {
      const expected = sourceNames[method];
      if (ids.length !== expected.length) throw new ToolRefusalError("专项证据数量不符。");
      const payloads = ids.map((id, i) => {
        const source = evidence?.get(id);
        if (
          !source ||
          source.run !== evidence?.run ||
          source.step >= evidence.step ||
          source.tool !== expected[i]
        )
          throw new ToolRefusalError("请使用同一运行的原始专项证据。");
        return source.payload;
      });
      let rows: MarketMethod["observations"];
      if (method === "leader-stock") {
        const prices = BARS.parse(payloads[0]),
          comparison = COMPARISON.parse(payloads[1]);
        rows = leadingStock(comparison, prices.dates, prices.volumes);
      } else if (method === "sector-rotation") {
        const market = MARKET.parse(payloads[0]);
        if (market.kind !== "rotation") throw new ToolRefusalError("缺少行业排名。");
        rows = rotationDays(market);
      } else {
        const market = MARKET.parse(payloads[1]),
          tape = BOARD_TAPE.parse(payloads[2]);
        if (market.kind !== "breadth" || tape.truncated)
          throw new ToolRefusalError("市场广度或榜单覆盖不足。");
        const prices = BARS.parse(payloads[0]);
        const closes = new Map(prices.dates.map((date, i) => [date, prices.closes[i] ?? null]));
        rows = boardDays(market, tape).map((row) => {
          const close = closes.get(row.date);
          return { ...row, detail: row.detail + ` 当日未复权收盘 ${close ?? "未知"} 元。` };
        });
      }
      const result = marketResult(
        method,
        ctx.input.symbol,
        ctx.input.date,
        rows,
        ids,
        coverage[method],
        invalidation[method],
      );
      return {
        payload: result,
        provenance: { source: "专项日终规则 V1", subject: ctx.input.symbol, as_of: ctx.input.date },
        summary: result.summary,
      };
    },
    render(result) {
      return [result.summary, result.coverage, invalidation[method]];
    },
  });
}
function ids(results: ToolOutcome[]) {
  return results.map((r) => {
    if (!r.evidence) throw Error("专项步骤缺少证据。");
    return r.evidence;
  });
}
export function marketWorkflow(ctx: WorkflowContext, workflow: Workflow, remote?: RemoteReview) {
  const method = MARKET_METHOD.shape.method.parse(workflow.id);
  const { input } = ctx;
  const from = addDays(input.date, -6);
  const price = {
    tool: priceHistoryTool(
      route(ctx.providers).capabilities.priceHistory,
      () => new Date(input.date + "T12:00:00Z"),
    ),
    args: () => ({ symbol: input.symbol, period: "1mo", end: input.date }),
  };
  const breadth = { tool: marketTool(input), args: () => ({ kind: "breadth", from }) };
  const sources =
    method === "leader-stock"
      ? [price, { tool: comparisonTool(input), args: () => ({ from }) }]
      : method === "sector-rotation"
        ? [{ tool: marketTool(input), args: () => ({ kind: "rotation", from }) }]
        : [price, breadth, { tool: boardTapeTool(input), args: () => ({}), retain: true }];
  return orderedWorkflow(
    ctx,
    workflow,
    [
      ...sources,
      {
        tool: calculateTool(ctx, method),
        args: (results: ToolOutcome[]) => ({ ids: ids(results) }),
        retain: true,
      },
    ],
    (results) => {
      const refs = ids(results);
      const result = MARKET_METHOD.parse(ctx.evidence.get(refs.at(-1)!)?.payload);
      return [
        `# ${workflow.label}`,
        result.summary + " [" + refs.at(-1) + "]",
        result.coverage,
        invalidation[method],
        "本次原始证据 " +
          refs
            .slice(0, -1)
            .map((id) => "[" + id + "]")
            .join(" "),
      ].join("\n\n");
    },
    remote,
  );
}

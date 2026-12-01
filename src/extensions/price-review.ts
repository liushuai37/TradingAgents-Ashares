import { route } from "../data/router.js";
import { priceHistoryTool } from "../tools/price-history.js";
import { openResearchMcp } from "../web/extensions/mcp.js";
import { auditPriceSeries, describeAudit, PRICE_AUDIT } from "./audit-price-series.js";
import { orderedWorkflow, type RemoteReview } from "./ordered-workflow.js";
import type { Workflow, WorkflowContext, WorkflowExecution } from "./registry.js";
export function dailyHistory(ctx: WorkflowContext, captureRetrievalTime = false) {
  return priceHistoryTool(
    route(ctx.providers).capabilities.priceHistory,
    () => new Date(`${ctx.input.date}T12:00:00Z`),
    captureRetrievalTime,
  );
}
export async function priceReview(
  ctx: WorkflowContext,
  workflow: Workflow,
  remote?: RemoteReview,
): Promise<WorkflowExecution> {
  const { input, evidence } = ctx;
  const mcp = await openResearchMcp(ctx.signal);
  try {
    const method = mcp.tools.find((t) => t.name === "mcp_price_method");
    if (!method) throw new Error("复核方法工具未注册。");
    const engine = orderedWorkflow(
      ctx,
      workflow,
      [
        { tool: method, args: () => ({}), retain: true },
        { tool: dailyHistory(ctx), args: () => ({ symbol: input.symbol, period: "5d", end: input.date }) },
        {
          tool: auditPriceSeries(input.symbol, input.date),
          args: (r) => ({ methodEvidenceId: r[0]!.evidence!, evidenceId: r[1]!.evidence! }),
          retain: true,
        },
      ],
      (results) => {
        const id = results.at(-1)?.evidence;
        const audit = PRICE_AUDIT.parse(id && evidence.get(id)?.payload);
        return `# 行情证据复核\n\n按方法清单 [${audit.methodEvidenceId}] 核验原始行情 [${audit.evidenceId}]。\n\n${describeAudit(audit)} [${id}]\n\n以上仅反映样本区间的已知行情。`;
      },
      remote,
    );
    return { ...engine, close: () => mcp.close() };
  } catch (e) {
    await mcp.close();
    throw e;
  }
}

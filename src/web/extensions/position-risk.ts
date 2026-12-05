import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import { archiveDay, archiveId } from "./session-archive.js";

const strategy = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: match the ledger's strategy name validation
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const price = z.string().regex(/^\d{1,12}(?:\.\d{1,4})?$/);
const stamp = z.iso.datetime({ offset: true });
export const riskDraftInput = z.strictObject({
  strategy,
  expectedRevision: revision,
  price: price.nullable().describe("未复权人民币价格，null 表示撤销该项阈值。"),
  reason: z.string().trim().min(1).max(1000),
});
const identity = { sessionId: archiveId, cycleId: archiveId, revision };
const threshold = { stopLoss: price.nullable(), takeProfit: price.nullable() };
const record = { ...identity, id: archiveId, recordedAt: stamp };
const quote = z.object({
  price: z.string(),
  source: z.string(),
  date: archiveDay,
  kind: z.enum(["minute", "daily", "saved-daily"]),
  priceBasis: z.literal("unadjusted"),
  currency: z.literal("CNY"),
  quotedAt: stamp,
  availableAt: stamp,
  dataVersion: z.string(),
  releaseId: z.union([z.string(), z.int()]).optional(),
  sourceEndpoint: z.string().optional(),
  taskId: archiveId.optional(),
  evidence: z.string().optional(),
});
const evaluation = z.object({
  ...identity,
  checkedAt: stamp,
  state: z.string(),
  quantity: z.int().nonnegative(),
  reason: z.string().nullable().optional(),
  quote: quote.nullable(),
  threshold: price.nullable(),
  alertId: archiveId.nullable().optional(),
});
const rule = z.object({ ...record, ...threshold, reason: z.string() });
const history = z.object({
  ...record,
  type: z.enum(["rule", "alert"]),
  stopLoss: price.nullable().optional(),
  takeProfit: price.nullable().optional(),
  reason: z.string().nullable().optional(),
  state: z.string().optional(),
  threshold: price.nullable().optional(),
  alertId: archiveId.nullable().optional(),
  quote: quote.nullable().optional(),
});
export const riskReader = {
  description:
    "查询本轮提交时已知且归属此会话的策略持仓、止损止盈价、最近监控状态和按时间倒序的规则变更与报警。revision 用于提交待人工核对的阈值提案。",
  output: z.object({
    sessionId: archiveId,
    anchorRunId: archiveId,
    symbol: z.string(),
    mode: z.enum(["offline", "tushare"]),
    strategy,
    asOf: archiveDay,
    knownAt: stamp,
    cycleId: archiveId.nullable(),
    quantity: z.int().nonnegative().nullable(),
    positionVerified: z.boolean(),
    revision: revision.nullable(),
    state: z.string(),
    rule: rule.nullable(),
    stateReason: z.string().nullable(),
    lastEvaluation: evaluation.nullable(),
    history: z.array(history).max(20),
    nextOffset: z.int().nonnegative().nullable(),
  }),
};

export function registerRiskReader(
  server: McpServer,
  origin: URL,
  scope: { sessionId: string; anchor: string; asOf: string },
  lease: string,
  readJson: (response: Response) => Promise<unknown>,
) {
  server.registerTool(
    "query_position_risk",
    {
      description: riskReader.description,
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        strategy,
        asOf: archiveDay.optional(),
        offset: z.int().nonnegative().optional(),
        limit: z.int().min(1).max(20).optional(),
      }),
      outputSchema: riskReader.output,
    },
    async (args, { signal }) => {
      const day = args.asOf ?? scope.asOf;
      if (day > scope.asOf) throw new Error("风控观察日不能晚于本轮截止日。");
      const url = new URL(
        `/api/research/sessions/${scope.sessionId}/archive/${scope.anchor}/position-risk`,
        origin,
      );
      url.search = new URLSearchParams({
        strategy: args.strategy,
        asOf: day,
        offset: String(args.offset ?? 0),
        limit: String(args.limit ?? 5),
      }).toString();
      const response = await fetch(url, {
        headers: { Accept: "application/json", "X-Research-Run-Lease": lease },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`无法读取该会话的持仓规则（HTTP ${response.status}）。`);
      }
      const page = riskReader.output.parse(await readJson(response));
      if (
        page.sessionId !== scope.sessionId ||
        page.anchorRunId !== scope.anchor ||
        page.strategy !== args.strategy ||
        page.asOf !== day
      )
        throw new Error("持仓规则与本轮授权不符。");
      for (const item of [
        ...page.history,
        ...(page.rule ? [page.rule] : []),
        ...(page.lastEvaluation ? [page.lastEvaluation] : []),
      ]) {
        if (
          item.sessionId !== page.sessionId ||
          item.cycleId !== page.cycleId ||
          afterTrigger("recordedAt" in item ? item.recordedAt : item.checkedAt, page.knownAt)
        )
          throw new Error("风控记录超出本轮持仓或知识时点。");
        if (
          "quote" in item &&
          item.quote &&
          (item.quote.date > day ||
            afterTrigger(item.quote.quotedAt, item.quote.availableAt) ||
            afterTrigger(item.quote.availableAt, page.knownAt))
        )
          throw new Error("报警报价超出可见时点。");
      }
      if (
        (page.rule && page.rule.revision !== page.revision) ||
        (page.lastEvaluation && page.lastEvaluation.revision !== page.revision)
      )
        throw new Error("风控评估关联的规则版本不符。");
      return { structuredContent: page, content: [{ type: "text" as const, text: JSON.stringify(page) }] };
    },
  );
}

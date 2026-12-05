import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import { archiveDay, archiveId } from "./session-archive.js";

const cash = z.string().regex(/^\d{1,14}(?:\.\d{1,2})?$/);
const bookedCash = z.string().regex(/^\d{1,14}\.\d{2}$/);
export const distributionInput = z.strictObject({
  recordDate: archiveDay,
  creditDate: archiveDay,
  cashAmount: cash,
  bonusShares: z.int().min(0).max(1_000_000_000),
  reference: z.string().trim().min(1).max(160),
});
const allocation = z.object({
  strategy: z.string(),
  recordShares: z.int().positive(),
  cashAmount: bookedCash,
  bonusShares: z.int().nonnegative(),
});
const receipt = z.object({
  ...distributionInput.shape,
  cashAmount: bookedCash,
  symbol: z.string(),
  mode: z.enum(["offline", "tushare"]),
  totalRecordShares: z.int().positive(),
  allocations: z.array(allocation).min(1),
});
const booked = receipt.extend({ id: archiveId, recordedAt: z.iso.datetime({ offset: true }) });
const identity = { sessionId: archiveId, anchorRunId: archiveId };
const listOutput = z.object({
  ...identity,
  asOf: archiveDay,
  knownAt: z.iso.datetime({ offset: true }),
  symbol: z.string(),
  mode: z.enum(["offline", "tushare"]),
  scope: z.literal("stock"),
  items: z.array(booked).max(20),
  total: z.int().nonnegative(),
  nextOffset: z.int().nonnegative().nullable(),
});
const previewOutput = z.object({ ...identity, preview: receipt });
export const distributionReaders = {
  query_distributions: {
    description: "查询本轮研究股票在观察日及知识时点已登记的券商分红送转回执和各策略分摊。",
    output: listOutput,
  },
  preview_distribution: {
    description: "用用户提供的券商实际到账数据预览登记日各策略的现金及送转股分摊。",
    output: previewOutput,
  },
};
function cents(s: string) {
  const [whole = "", fraction = ""] = s.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}
function checkReceipt(row: z.infer<typeof receipt>) {
  if (
    row.recordDate > row.creditDate ||
    new Set(row.allocations.map((a) => a.strategy)).size !== row.allocations.length ||
    row.allocations.reduce((n, a) => n + a.recordShares, 0) !== row.totalRecordShares ||
    row.allocations.reduce((n, a) => n + a.bonusShares, 0) !== row.bonusShares ||
    row.allocations.reduce((n, a) => n + cents(a.cashAmount), 0n) !== cents(row.cashAmount)
  )
    throw new Error("分配明细与券商入账总数不符。");
}
type Scope = { sessionId: string; anchor: string; asOf: string; symbol?: string; mode?: string };
export function checkDistribution(raw: unknown, input: z.infer<typeof distributionInput>, scope: Scope) {
  const row = receipt.parse(raw);
  checkReceipt(row);
  if (
    row.recordDate !== input.recordDate ||
    row.creditDate !== input.creditDate ||
    row.reference !== input.reference ||
    row.bonusShares !== input.bonusShares ||
    cents(row.cashAmount) !== cents(input.cashAmount) ||
    row.creditDate > scope.asOf ||
    (scope.symbol && row.symbol !== scope.symbol) ||
    (scope.mode && row.mode !== scope.mode)
  )
    throw new Error("分红送转回执与本轮提交不一致。");
}
export function registerDistributionReaders(
  server: McpServer,
  origin: URL,
  scope: Scope,
  lease: string,
  bounded: (response: Response) => Promise<unknown>,
) {
  const path = `/api/research/sessions/${scope.sessionId}/archive/${scope.anchor}/distributions`;
  const annotations = { readOnlyHint: true, openWorldHint: false };
  async function load(url: URL, signal: AbortSignal, input?: z.infer<typeof distributionInput>) {
    const response = await fetch(url, {
      method: input ? "POST" : "GET",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Research-Run-Lease": lease },
      ...(input ? { body: JSON.stringify(input) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`读取分红送转失败（HTTP ${response.status}）。`);
    }
    return bounded(response);
  }
  const query = distributionReaders.query_distributions;
  server.registerTool(
    "query_distributions",
    {
      annotations,
      description: query.description,
      outputSchema: query.output,
      inputSchema: z.strictObject({
        asOf: archiveDay.optional(),
        offset: z.int().nonnegative().optional(),
        limit: z.int().min(1).max(20).optional(),
      }),
    },
    async ({ asOf = scope.asOf, offset = 0, limit = 5 }, { signal }) => {
      if (asOf > scope.asOf) throw new Error("查询日期超出研究截止日。");
      const url = new URL(path, origin);
      url.search = new URLSearchParams({ asOf, offset: String(offset), limit: String(limit) }).toString();
      const value = listOutput.parse(await load(url, signal));
      if (
        value.sessionId !== scope.sessionId ||
        value.anchorRunId !== scope.anchor ||
        value.asOf !== asOf ||
        (scope.mode && value.mode !== scope.mode) ||
        (scope.symbol && value.symbol !== scope.symbol) ||
        value.items.length > limit ||
        value.items.some(
          (row) =>
            row.symbol !== value.symbol ||
            row.mode !== value.mode ||
            row.creditDate > asOf ||
            afterTrigger(row.recordedAt, value.knownAt),
        )
      )
        throw new Error("分配记录超出研究范围。");
      for (const item of value.items) checkReceipt(item);
      return { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
    },
  );
  const preview = distributionReaders.preview_distribution;
  server.registerTool(
    "preview_distribution",
    {
      annotations,
      description: preview.description,
      outputSchema: preview.output,
      inputSchema: distributionInput,
    },
    async (args, { signal }) => {
      if (args.creditDate > scope.asOf) throw new Error("到账日晚于研究截止日。");
      const value = previewOutput.parse(await load(new URL(`${path}/preview`, origin), signal, args));
      if (value.sessionId !== scope.sessionId || value.anchorRunId !== scope.anchor)
        throw new Error("分摊预览会话不符。");
      checkDistribution(value.preview, args, scope);
      return { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
    },
  );
}

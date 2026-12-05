import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import { riskDraftInput } from "./position-risk.js";
import { archiveDay, archiveId } from "./session-archive.js";

const strategy = riskDraftInput.shape.strategy;
const day = archiveDay;
const clock = z.iso.datetime({ offset: true });
const version = z.string().regex(/^[a-f0-9]{64}$/);
const dataset = z.literal("fina_audit");
const state = z.enum([
  "offline",
  "no_position",
  "waiting",
  "unconfigured",
  "unauthorized",
  "failed",
  "empty",
  "observed",
  "stale",
]);
export const disclosurePageInput = z.strictObject({
  strategy,
  asOf: day.optional(),
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(20).optional(),
});
const coverage = z.object({
  state,
  reason: z.string().nullable(),
  source: dataset,
  from: day.nullable(),
  to: day.nullable(),
  checkedAt: clock.nullable(),
  linkedAt: clock.nullable().optional(),
  firstSeenAt: clock.nullable(),
  dataVersion: version.nullable(),
  count: z.int().nonnegative().nullable(),
  sourceName: z.string().nullable().optional(),
  requestId: z.string().nullable().optional(),
  availableAt: clock.nullable().optional(),
  upstreamState: z.string().nullable().optional(),
  upstreamReason: z.string().nullable().optional(),
  lastState: state.optional(),
});
const record = z.object({
  id: z.string().min(1),
  mode: z.literal("tushare"),
  cycleId: archiveId,
  sessionId: archiveId,
  symbol: z.string(),
  strategy,
  quantity: z.int().nonnegative(),
  source: dataset,
  sourceName: z.string(),
  requestId: z.string(),
  availableAt: clock,
  dataVersion: version,
  rawDataVersion: version.optional(),
  rawAvailableAt: clock.optional(),
  riskSince: clock.nullable().optional(),
  annDate: day,
  annPrecision: z.literal("day"),
  endDate: day,
  openingDate: day.optional(),
  announcementRelation: z.enum(["earlier_day", "later_day", "same_day"]).optional(),
  raw: z.record(z.string(), z.string().nullable()),
  opinion: z.string(),
  classification: z.enum(["adverse", "disclaimer"]).nullable(),
  priorClassification: z.enum(["adverse", "disclaimer"]).nullable(),
  absent: z.boolean(),
  status: z.enum(["baseline", "alert", "revised", "withdrawn", "missing", "restored"]),
  firstSeenAt: clock,
  recordedAt: clock,
  priorId: z.string().nullable(),
  alertId: z.string().nullable(),
  relatedAlertId: z.string().nullable(),
});

export const disclosureReader = {
  description:
    "读取本会话策略持仓在本轮知识时点已留存的年报审计意见（fina_audit），含覆盖窗口、报告期、原始行、公告日期及首次入库时刻。公告只精确到日；missing 留存上次意见，withdrawn 表示其后明确订正。",
  output: z.object({
    sessionId: archiveId,
    anchorRunId: archiveId,
    mode: z.enum(["offline", "tushare"]),
    symbol: z.string(),
    strategy,
    asOf: day,
    knownAt: clock,
    cycleId: archiveId.nullable(),
    quantity: z.int().nonnegative(),
    positionVerified: z.boolean(),
    state,
    stateReason: z.string().nullable(),
    coverage,
    records: z.array(record).max(20),
    nextOffset: z.int().nonnegative().nullable(),
  }),
};
export type DisclosureScope = { sessionId: string; anchor: string; asOf: string; symbol?: string; mode?: string };
type Page = z.infer<typeof disclosureReader.output>;
type SharedPage = Pick<Page,"sessionId"|"anchorRunId"|"asOf"|"strategy"|"symbol"|"mode"|"knownAt"|"cycleId"|"nextOffset"|"state"|"positionVerified"> &
  {records: readonly unknown[]; coverage: Omit<Page["coverage"], "source">};
export function validateDisclosureScope(page: SharedPage, scope: DisclosureScope, requestedStrategy: string, asOf: string) {
  if (
    page.sessionId !== scope.sessionId ||
    page.anchorRunId !== scope.anchor ||
    page.asOf !== asOf ||
    page.strategy !== requestedStrategy ||
    (scope.symbol && page.symbol !== scope.symbol) ||
    (scope.mode && page.mode !== scope.mode)
  )
    throw new Error("披露记录超出本轮会话、证券或策略范围。");
  const cov = page.coverage;
  if (
    cov.state !== page.state ||
    (cov.from && cov.to && cov.from > cov.to) ||
    (cov.to && cov.to > asOf) ||
    [cov.checkedAt, cov.linkedAt, cov.firstSeenAt, cov.availableAt].some(
      (t) => t && afterTrigger(t, page.knownAt),
    )
  )
    throw new Error("披露查询覆盖超出本轮观察日或知识时间。");
  if (
    (!page.cycleId || !page.positionVerified || page.mode === "offline") &&
    (page.records.length ||
      page.nextOffset !== null ||
      cov.dataVersion ||
      (cov.count !== null && cov.count > 0))
  )
    throw new Error("该会话没有此披露所对应的有效持仓数据。");
}

export function validateDisclosures(page: Page, scope: DisclosureScope, requestedStrategy: string, asOf: string) {
  validateDisclosureScope(page, scope, requestedStrategy, asOf);
  for (const r of page.records) {
    if (
      r.cycleId !== page.cycleId ||
      r.sessionId !== scope.sessionId ||
      r.strategy !== page.strategy ||
      r.symbol !== page.symbol ||
      r.annDate > asOf ||
      (r.openingDate && r.openingDate > asOf) ||
      r.endDate > r.annDate ||
      afterTrigger(r.firstSeenAt, r.recordedAt) ||
      [r.availableAt, r.rawAvailableAt, r.riskSince].some((t) => t && afterTrigger(t, r.recordedAt)) ||
      afterTrigger(r.recordedAt, page.knownAt)
    )
      throw new Error("财务审计意见超出持仓周期或可知时点。");
    const rawDateMatches = (value: unknown, normalized: string) =>
      value === normalized || value === normalized.replaceAll("-", "");
    if (
      r.raw.ts_code !== r.symbol ||
      !rawDateMatches(r.raw.ann_date, r.annDate) ||
      !rawDateMatches(r.raw.end_date, r.endDate) ||
      r.raw.audit_result !== r.opinion
    )
      throw new Error("原始审计行与披露标的、日期或意见不符。");
  }
}

export async function fetchDisclosurePage(
  resource: "disclosures" | "announcements",
  args: z.infer<typeof disclosurePageInput>,
  origin: URL,
  scope: DisclosureScope,
  lease: string,
  signal: AbortSignal,
  readJson: (response: Response) => Promise<unknown>,
) {
  const asOf = args.asOf ?? scope.asOf;
  if (asOf > scope.asOf) throw new Error("披露观察日不能晚于研究截止日。");
  const url = new URL(`/api/research/sessions/${scope.sessionId}/archive/${scope.anchor}/${resource}`, origin);
  url.search = new URLSearchParams({
    strategy: args.strategy, asOf, offset: String(args.offset ?? 0), limit: String(args.limit ?? 5),
  }).toString();
  const response = await fetch(url, {
    headers: { Accept: "application/json", "X-Research-Run-Lease": lease },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`无法读取该持仓的已知披露（HTTP ${response.status}）。`);
  }
  return { data: await readJson(response), asOf };
}

export function registerDisclosureReader(
  server: McpServer, origin: URL, scope: DisclosureScope, lease: string,
  readJson: (response: Response) => Promise<unknown>,
) {
  server.registerTool(
    "query_position_disclosures",
    {
      description: disclosureReader.description,
      inputSchema: disclosurePageInput,
      outputSchema: disclosureReader.output,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { signal }) => {
      const { data, asOf } = await fetchDisclosurePage("disclosures", args, origin, scope, lease, signal, readJson);
      const page = disclosureReader.output.parse(data);
      validateDisclosures(page, scope, args.strategy, asOf);
      return { structuredContent: page, content: [{ type: "text", text: JSON.stringify(page) }] };
    },
  );
}

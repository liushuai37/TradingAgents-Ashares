import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import { archiveDay, archiveId } from "./session-archive.js";
import { riskDraftInput } from "./position-risk.js";

const strategy = riskDraftInput.shape.strategy;
const digest = riskDraftInput.shape.expectedRevision;
const condition = z.enum(["turtle_exit", "channel_exit", "protective_stop"]);
const stamp = z.iso.datetime({ offset: true });
const evidence = z.string().regex(/^e[1-9][0-9]{0,15}$/);
const day = archiveDay;
const state = z.enum([
  "no_position",
  "unconfigured",
  "cleared",
  "waiting_evidence",
  "stale_evidence",
  "failed",
  "no_match",
  "matched",
  "withdrawn",
]);
const paging = { offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(20).optional() };
const mode = z.enum(["offline", "tushare"]);
const request = z.strictObject({ strategy, asOf: day.optional(), ...paging });
const scope = {
  sessionId: archiveId,
  anchorRunId: archiveId,
  strategy,
  asOf: day,
  knownAt: stamp,
  mode,
  symbol: z.string(),
  cycleId: archiveId.nullable(),
  nextOffset: z.int().nonnegative().nullable(),
};
const citation = z.object({
  runId: archiveId,
  sessionId: archiveId,
  evidenceId: evidence,
  instanceId: digest,
  observationId: digest,
  stateId: digest,
  reportDigest: digest,
  runDate: day,
  reportedAt: stamp,
  asOf: day,
  symbol: z.string(),
  mode,
  dataVersion: z.string(),
  ruleVersion: z.string(),
});
const choice = z.object({
  instanceId: digest,
  frameworkId: z.literal("turtle"),
  variant: z.string(),
  samplingPeriod: z.literal("1d"),
  stateId: digest,
  ruleVersion: z.string(),
  conditions: z.array(condition).max(3),
});
const identity = {
  id: archiveId,
  sessionId: archiveId,
  cycleId: archiveId,
  revision: digest,
  instanceId: digest.nullable(),
  condition: condition.nullable(),
};
const rule = z.object({ ...identity, recordedAt: stamp, reason: z.string(), source: citation.nullable() });
const observation = z.object({
  asOf: day,
  stateId: digest,
  dataVersion: z.string(),
  ruleVersion: z.string(),
  sourceRetrievedAt: stamp.nullable().optional(),
  availableAt: stamp.nullable().optional(),
});
const event = z.object({
  eventId: z.string(),
  instanceId: digest,
  tradeDate: day,
  kind: z.literal("turtleExit"),
  operation: z.enum(["confirmed", "revised", "withdrawn"]),
  knownAt: stamp,
  sourceRef: z.object({
    objectId: z.string(),
    dataVersion: z.string(),
    stateId: digest,
    ruleVersion: z.string(),
  }),
});
const evaluation = z.object({
  ...identity,
  checkedAt: stamp,
  asOf: day,
  state,
  reason: z.string().nullable(),
  observation: observation.nullable(),
  event: event.nullable(),
  alertId: archiveId.nullable(),
  relatedAlertId: archiveId.nullable().optional(),
  unverifiedDays: z.array(day).optional(),
});
export const dynamicExitTools = {
  query_dynamic_exit: {
    description:
      "读取本轮策略持仓的动态退出规则、可选框架、证据核验和提醒。revision 可用于提出动态退出草稿。",
    output: z.object({
      ...scope,
      quantity: z.int().nonnegative(),
      positionVerified: z.boolean(),
      revision: digest.nullable(),
      state,
      stateReason: z.string().nullable(),
      rule: rule.nullable(),
      lastEvaluation: evaluation.nullable(),
      choices: z.array(choice),
      history: z
        .array(
          z.union([
            rule.extend({ type: z.literal("rule") }),
            evaluation.extend({ type: z.enum(["evaluation", "alert"]), recordedAt: stamp }),
          ]),
        )
        .max(20),
    }),
  },
  query_exit_sources: {
    description:
      "列出本会话已完成报告内实际引用所选海龟实例的冻结证据。使用 runId 和 evidenceId 指定草稿来源。",
    output: z.object({ ...scope, instanceId: digest, items: z.array(citation).max(20) }),
  },
};
export const exitDraftInput = z
  .strictObject({
    strategy,
    instanceId: digest.nullable(),
    condition: condition.nullable(),
    expectedRevision: digest,
    reason: z.string().trim().max(1000).optional().describe("人工说明。未引用可核验报告或清除条件时必填。"),
    sourceRunId: z.uuid().optional(),
    sourceEvidenceId: evidence.optional(),
  })
  .refine(
    (p) =>
      Boolean(p.instanceId) === Boolean(p.condition) &&
      Boolean(p.reason || p.sourceRunId) &&
      (!p.sourceEvidenceId || Boolean(p.sourceRunId)) &&
      (!p.sourceRunId || Boolean(p.instanceId)),
    "请选择有效条件及其报告依据或填写人工说明；清除条件时需说明原因。",
  );

type ReaderScope = { sessionId: string; anchor: string; asOf: string; symbol?: string; mode?: string };
type Page =
  | z.infer<typeof dynamicExitTools.query_dynamic_exit.output>
  | z.infer<typeof dynamicExitTools.query_exit_sources.output>;
type Source = z.infer<typeof citation>;

function checkCitation(ref: Source, page: Page, instance: string | null) {
  if (
    ref.sessionId !== page.sessionId ||
    ref.symbol !== page.symbol ||
    ref.mode !== page.mode ||
    ref.instanceId !== instance ||
    ref.asOf > ref.runDate ||
    ref.runDate > page.asOf ||
    afterTrigger(ref.reportedAt, page.knownAt)
  )
    throw new Error("退出依据超出本轮会话、实例或知识时点。");
}

export function validateExitPage(
  page: Page,
  bound: ReaderScope,
  requestedStrategy: string,
  asOf: string,
  instance?: string,
) {
  if (
    page.sessionId !== bound.sessionId ||
    page.anchorRunId !== bound.anchor ||
    page.strategy !== requestedStrategy ||
    page.asOf !== asOf ||
    (bound.symbol && bound.symbol !== page.symbol) ||
    (bound.mode && bound.mode !== page.mode)
  )
    throw new Error("退出条件不属于本轮授权。");
  if ("items" in page) {
    if (page.instanceId !== instance || (!page.cycleId && page.items.length))
      throw new Error("依据与持仓周期不符。");
    for (const item of page.items) checkCitation(item, page, page.instanceId);
  } else {
    if (
      (page.rule && page.rule.revision !== page.revision) ||
      (page.lastEvaluation && page.lastEvaluation.revision !== page.revision)
    )
      throw new Error("动态退出规则版本不一致。");
    for (const item of [
      ...page.history,
      ...(page.rule ? [page.rule] : []),
      ...(page.lastEvaluation ? [page.lastEvaluation] : []),
    ]) {
      if (
        item.sessionId !== page.sessionId ||
        item.cycleId !== page.cycleId ||
        afterTrigger("checkedAt" in item ? item.checkedAt : item.recordedAt, page.knownAt)
      )
        throw new Error("退出记录超出本轮持仓或知识边界。");
      if ("source" in item && item.source) checkCitation(item.source, page, item.instanceId);
      if (
        "observation" in item &&
        (item.asOf > asOf ||
          item.unverifiedDays?.some((d) => d > item.asOf) ||
          (item.observation &&
            (item.observation.asOf > asOf ||
              [item.observation.availableAt, item.observation.sourceRetrievedAt].some(
                (t) => t && afterTrigger(t, item.checkedAt),
              ))) ||
          (item.event &&
            (item.event.instanceId !== item.instanceId ||
              item.event.tradeDate > asOf ||
              afterTrigger(item.event.knownAt, item.checkedAt))))
      )
        throw new Error("退出评估引用了尚不可知或不属于该实例的观察。");
    }
  }
}

export function registerExitReaders(
  server: McpServer,
  origin: URL,
  bound: ReaderScope,
  lease: string,
  readJson: (r: Response) => Promise<unknown>,
) {
  const annotations = { readOnlyHint: true, openWorldHint: false };
  async function fetchPage(args: z.infer<typeof request>, signal: AbortSignal, instance?: string) {
    const asOf = args.asOf ?? bound.asOf;
    if (asOf > bound.asOf) throw new Error("退出观察日不能晚于研究日。");
    const url = new URL(
      `/api/research/sessions/${bound.sessionId}/archive/${bound.anchor}/exit-condition${instance ? "/sources" : ""}`,
      origin,
    );
    url.search = new URLSearchParams({
      strategy: args.strategy,
      asOf,
      limit: String(args.limit ?? 5),
      offset: String(args.offset ?? 0),
      ...(instance ? { instanceId: instance } : {}),
    }).toString();
    const res = await fetch(url, {
      headers: { Accept: "application/json", "X-Research-Run-Lease": lease },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`无法读取持仓退出条件（HTTP ${res.status}）。`);
    }
    return readJson(res);
  }
  const view = dynamicExitTools.query_dynamic_exit;
  const sources = dynamicExitTools.query_exit_sources;
  server.registerTool(
    "query_dynamic_exit",
    { description: view.description, annotations, inputSchema: request, outputSchema: view.output },
    async (args, { signal }) => {
      const page = view.output.parse(await fetchPage(args, signal));
      validateExitPage(page, bound, args.strategy, args.asOf ?? bound.asOf);
      return { structuredContent: page, content: [{ type: "text", text: JSON.stringify(page) }] };
    },
  );
  server.registerTool(
    "query_exit_sources",
    {
      description: sources.description,
      annotations,
      inputSchema: request.extend({ instanceId: digest }),
      outputSchema: sources.output,
    },
    async (args, { signal }) => {
      const page = sources.output.parse(await fetchPage(args, signal, args.instanceId));
      validateExitPage(page, bound, args.strategy, args.asOf ?? bound.asOf, args.instanceId);
      return { structuredContent: page, content: [{ type: "text", text: JSON.stringify(page) }] };
    },
  );
}

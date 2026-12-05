import { z } from "zod";
import { createHash } from "node:crypto";
import { defineTool } from "./tool.js";
import { describeTurtleEvent, turtleEvent, turtleKinds } from "./turtle-observation.js";
import { describeDragonEvent, dragonEvent } from "./dragon-observation.js";
import { describeSectorEvent, sectorEvent, sectorKinds } from "./sector-observation.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const instant = z.iso.datetime({ offset: true });
const archivedNotice = z.object({
  raw: z.strictObject({
    ts_code: z.string(), ann_date: z.string().regex(/^\d{8}$/),
    title: z.string().min(1), name: z.string().nullable(), url: z.httpUrl(), rec_time: z.string().nullable(),
  }),
  availableAt: instant, checkedAt: instant, dataVersion: digest,
});
const dimensions = ["news", "announcements", "policy", "sentiment", "fundamentals", "funds"] as const;
const kinds = {
  fractals: "分型",
  strokes: "笔",
  segments: "线段",
  centers: "中枢",
  moves: "走势",
  strokeCenters: "笔级中枢",
  strokeMoves: "笔级走势",
  ...turtleKinds,
  ...sectorKinds,
  dragonListing: "龙虎榜上榜披露",
};
const operations = { confirmed: "确认", revised: "修订", withdrawn: "撤回" };
const structureEvidence = z.partialRecord(z.enum(["id","kind","level","direction","status","lifecycle","start","end",
  "confirmed_at","first_seen_at","updated_at","start_price","end_price","price","low","high","zd","zg","dd","gg"]),
  z.union([z.string(), z.number(), z.null()]));
const dimensionLabels = {
  news: "新闻",
  announcements: "公告",
  policy: "政策",
  sentiment: "情绪",
  fundamentals: "基本面",
  funds: "资金",
};

export const AUTOMATIC_TRIGGER = z.object({
  id: digest,
  ruleId: z.uuid(),
  sourceObservationId: digest.nullable().optional(),
  strategy: z.string().min(1).max(80),
  mode: z.enum(["tushare", "offline"]),
  signal: z.object({
    eventId: digest,
    instanceId: digest,
    symbol: z.string().regex(/^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$/),
    tradeDate: z.iso.date(),
    kind: z.enum(Object.keys(kinds) as (keyof typeof kinds)[]),
    operation: z.enum(["confirmed", "revised", "withdrawn"]),
    confirmedAt: instant,
    knownAt: instant,
    before: z.union([turtleEvent, dragonEvent, sectorEvent, structureEvidence]).nullable().optional(),
    after: z.union([turtleEvent, dragonEvent, sectorEvent, structureEvidence]).nullable().optional(),
    sourceRef: z.object({
      frameworkId: z.enum(["chanlun", "turtle", "dragon-tiger", "sector-rotation"]).optional(),
      objectId: z.string().min(1),
      dataVersion: z.string().min(1),
      stateId: digest,
      generation: z.int().positive().optional(),
      eventSeq: z.int().positive().optional(),
      runId: digest.optional(),
      ruleVersion: z.string().optional(),
      archiveDay: z.iso.date().optional(),
      sourceRetrievedAt: instant.optional(),
    }),
    historicalReplay: z.boolean(),
    triggerEligible: z.boolean(),
  }),
  frameworks: z
    .array(
      z.object({
        instanceId: digest,
        frameworkId: z.string(),
        period: z.string(),
        triggered: z.boolean(),
        status: z.enum(["captured", "missing"]),
        observationId: digest.optional(),
      }),
    )
    .min(1)
    .max(8),
  dimensions: z
    .array(
      z.object({
        dimension: z.enum(dimensions),
        label: z.string(),
        status: z.enum(["captured", "missing"]),
        sources: z
          .array(
            z.object({
              runId: z.string().min(1).optional(),
              sourceKind: z.enum(["framework", "announcement"]).optional(),
              notice: archivedNotice.optional(),
              observationId: digest.optional(),
              instanceId: digest.optional(),
              evidence: z.string().min(1),
              source: z.string().min(1),
              asOf: z.iso.date(),
              summary: z.string().min(1),
            }),
          )
          .max(3),
      }),
    )
    .length(6),
});
export type AutomaticTrigger = z.infer<typeof AUTOMATIC_TRIGGER>;

/** Date.parse truncates server microseconds. Preserve fractional digits for cutoff comparisons. */
function nanos(value: string) {
  const valid = instant.parse(value);
  const fraction = /\.(\d+)/.exec(valid)?.[1] ?? "";
  return BigInt(Date.parse(valid)) * 1_000_000n + BigInt(fraction.padEnd(9, "0").slice(3, 9));
}

export function afterTrigger(value: string, knownAt: string) {
  return nanos(value) > nanos(knownAt);
}

function validNotice(source: AutomaticTrigger["dimensions"][number]["sources"][number], trigger: AutomaticTrigger) {
  const notice = source.notice;
  if (!notice || trigger.mode !== "tushare" || notice.raw.ts_code !== trigger.signal.symbol ||
      notice.raw.ann_date !== source.asOf.replaceAll("-", "") ||
      afterTrigger(notice.availableAt, notice.checkedAt) || afterTrigger(notice.checkedAt, trigger.signal.knownAt)) return false;
  const canonical = JSON.stringify(notice.raw, Object.keys(notice.raw).sort());
  return createHash("sha256").update(canonical).digest("hex") === source.evidence;
}

export function validateTrigger(trigger: AutomaticTrigger) {
  const { signal, frameworks, dimensions: evidence } = trigger;
  const source = signal.sourceRef.frameworkId ?? frameworks.find((f) => f.triggered)?.frameworkId ?? "chanlun";
  const isTurtle = Object.hasOwn(turtleKinds, signal.kind);
  const isDragon = signal.kind === "dragonListing";
  const isSector = Object.hasOwn(sectorKinds, signal.kind);
  const visibleDay = new Date(Date.parse(signal.knownAt) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const late = visibleDay > signal.tradeDate;
  if (
    (source === "turtle") !== isTurtle ||
    (source === "sector-rotation") !== isSector ||
    (isSector && (
      (signal.operation === "withdrawn" ? !signal.before || !!signal.after : !signal.after) ||
      [signal.before, signal.after].some((e) => e && (!("previousRank" in e) || e.kind !== signal.kind ||
        e.date !== signal.tradeDate || e.id !== signal.sourceRef.objectId)) ||
      !signal.sourceRef.sourceRetrievedAt || afterTrigger(signal.sourceRef.sourceRetrievedAt, signal.knownAt))) ||
    (source === "dragon-tiger") !== isDragon ||
    (isDragon && ((signal.operation === "withdrawn" ? !signal.before || !!signal.after : !signal.after)
      || [signal.before, signal.after].some((r) => r && (!("seatCoverage" in r) || r.date !== signal.tradeDate || r.id !== signal.sourceRef.objectId))
      || (signal.sourceRef.sourceRetrievedAt && afterTrigger(signal.sourceRef.sourceRetrievedAt, signal.knownAt)))) ||
    (isTurtle && [signal.before, signal.after].some((record) =>
      record && (!("unitsBefore" in record) || record.date > signal.tradeDate || record.kind !== signal.kind))) ||
    afterTrigger(signal.confirmedAt, signal.knownAt) ||
    visibleDay < signal.tradeDate ||
    signal.historicalReplay !== late ||
    signal.triggerEligible === signal.historicalReplay ||
    new Set(evidence.map((d) => d.dimension)).size !== dimensions.length ||
    evidence.some(
      (d) =>
        (d.status === "captured") !== Boolean(d.sources.length) ||
        d.sources.some((s) => s.asOf > signal.tradeDate ||
          (s.sourceKind === "announcement"
            ? d.dimension !== "announcements" || !validNotice(s, trigger)
            : s.notice !== undefined || (s.sourceKind === "framework"
            ? !s.observationId || !s.instanceId || s.evidence !== s.observationId ||
              !(s.observationId === trigger.sourceObservationId && s.instanceId === signal.instanceId ||
                frameworks.some((f) => f.instanceId === s.instanceId && f.observationId === s.observationId))
            : !s.runId))),
    ) ||
    new Set(frameworks.map((f) => f.instanceId)).size !== frameworks.length ||
    frameworks.some(
      (f) =>
        f.triggered !== (f.instanceId === signal.instanceId) ||
        (f.triggered && f.frameworkId !== source) ||
        (f.triggered && trigger.sourceObservationId != null && f.observationId !== trigger.sourceObservationId) ||
        (f.status === "captured") !== Boolean(f.observationId),
    )
  ) {
    throw new Error("自动研究触发证据的范围、时间或覆盖记录不一致。");
  }
  return trigger;
}

export function describeTrigger(t: AutomaticTrigger) {
  const s = t.signal;
  const selections = t.frameworks.map(
    (f) =>
      `${f.frameworkId} ${f.period}（${f.triggered ? "本次触发" : "随同研究"}，${f.status === "captured" ? "已冻结" : "缺少观察"}）`,
  );
  const evidence = t.dimensions.map((d) => {
    const facts = d.sources.map(
      (item) =>
        `${item.asOf} ${item.source}，${item.summary}（${item.sourceKind === "announcement" ? "冻结公告 " + item.evidence : item.sourceKind === "framework" ? "冻结观察 " + item.observationId : "原研究 " + item.runId + "，原证据 " + item.evidence}）`,
    );
    return `${dimensionLabels[d.dimension]} · ${facts.length ? facts.join("。") : "触发时缺少已留存证据"}。`;
  });
  return [
    `策略「${t.strategy}」在 ${s.symbol} 观察到${kinds[s.kind]}${operations[s.operation]}。对象 ${s.sourceRef.objectId}，确认时间 ${s.confirmedAt}，系统可见时间 ${s.knownAt}，行情版本 ${s.sourceRef.dataVersion}。`,
    ...([["原记录", s.before], ["本次记录", s.after]] as const).flatMap(([label, record]) =>
      record && "unitsBefore" in record ? [`${label}：${describeTurtleEvent(record)}。`] :
        record && "previousRank" in record ? [`${label}：${describeSectorEvent(record)}。`] :
        record && "seatCoverage" in record ? [`${label}：${describeDragonEvent(record)}。`] : []),
    `选定框架包括${selections.join("、")}。随同研究的框架按其实际观察参与研判。`,
    ...evidence,
    "资金数据按原记录的指标、单位与范围读取。成交额表示成交规模，资金净流入须有对应的流入流出或净额记录。",
  ]
    .map((line) =>
      line
        .replaceAll("[", "〔")
        .replaceAll("]", "〕")
        .replace(/[\r\n]+/g, " "),
    )
    .join("\n\n");
}

export function automaticTriggerTool(payload: AutomaticTrigger) {
  return defineTool({
    name: "read_automatic_trigger",
    kind: "data",
    parallelSafe: true,
    description: "读取本轮信号、选定框架及触发时已留存的六个研究维度。",
    input: z.strictObject({}),
    output: AUTOMATIC_TRIGGER,
    async run() {
      return {
        payload,
        summary: describeTrigger(payload),
        provenance: {
          source: "自动研究触发归档",
          subject: payload.signal.symbol,
          as_of: payload.signal.tradeDate,
        },
      };
    },
  });
}

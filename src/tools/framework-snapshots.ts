import { z } from "zod";
import { defineTool } from "./tool.js";
import { describeTurtle, turtleSummary } from "./turtle-observation.js";
import { describeDragon, dragonSummary } from "./dragon-observation.js";
import { describeSector, sectorSummary } from "./sector-observation.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const counts = z.record(z.string(), z.number().int().nonnegative());
const quote = z.object({ date: z.iso.date(), close: z.number().positive() }).nullable();
const priceSummary = z.object({
  counts,
  observations: z.int().nonnegative(),
  missingCloses: z.int().nonnegative(),
  first: quote,
  last: quote,
  changePct: z.number().nullable(),
  priceBasis: z.literal("unadjusted"),
  currency: z.literal("CNY"),
  complete: z.boolean(),
  priceSource: z.string().min(1),
  methodId: z.literal("price-evidence-review"),
  methodVersion: z.string().min(1),
  suspendedSessions: z.array(z.iso.date()),
  missingSessions: z.array(z.iso.date()),
  windowStart: z.iso.date(),
  windowEnd: z.iso.date(),
});
export const FRAMEWORK_SNAPSHOTS = z.object({
  frameworks: z
    .array(
      z
        .object({
          instanceId: digest,
          stateId: digest,
          observationId: digest,
          frameworkId: z.string(),
          variant: z.string().optional(),
          source: z.string().optional(),
          symbol: z.string(),
          samplingPeriod: z.string(),
          asOf: z.iso.date(),
          sourceRetrievedAt: z.iso.datetime({ offset: true }).nullable().optional(),
          t0: z.iso.date(),
          dataVersion: z.string(),
          ruleVersion: z.string(),
          parameters: z.record(z.string(), z.json()).optional(),
          availableAt: z.string().nullable().optional(),
          consumedAt: z.string().nullable().optional(),
          generation: z.int().optional(),
          lastMinuteEndAt: z.string().nullable().optional(),
          coverage: z.object({ status: z.string().optional(), dayState: z.string().optional() }).optional(),
          continuityCount: z.int().nonnegative().optional(),
          internalMissingSlotCount: z.int().nonnegative().nullable().optional(),
          hasInternalGaps: z.boolean().nullable().optional(),
          summary: z.union([
            turtleSummary,
            dragonSummary,
            sectorSummary,
            priceSummary,
            z.object({
              counts,
              statuses: z.record(z.string(), counts).optional(),
              strokeStructureCounts: counts.optional(),
            }),
          ]),
        })
        .refine((row) => {
          const summary = row.summary;
          if ("sectorCount" in summary) {
            return row.frameworkId === "sector-rotation" && row.samplingPeriod === "1d" && row.asOf === summary.date;
          }
          if (row.frameworkId === "sector-rotation") return false;
          if ("lastListedDay" in summary) {
            return row.frameworkId === "dragon-tiger" && row.samplingPeriod === "disclosure"
              && (!summary.lastListedDay || summary.lastListedDay <= row.asOf)
              && (summary.coverage === "listed") === (summary.lastListedDay === row.asOf);
          }
          if (row.frameworkId === "dragon-tiger") return false;
          if ("units" in summary) {
            return row.frameworkId === "turtle" && row.samplingPeriod === "1d"
              && summary.tradeDate === row.asOf && (!summary.lastQuoteDate || summary.lastQuoteDate <= row.asOf)
              && summary.events.every((event) => event.date === row.asOf);
          }
          if (row.frameworkId === "turtle") return false;
          if (!("methodId" in summary)) return row.frameworkId !== "price-evidence";
          return (
            row.frameworkId === "price-evidence" &&
            summary.windowEnd <= row.asOf &&
            summary.windowStart <= summary.windowEnd &&
            [summary.first, summary.last].every(
              (q) => !q || (q.date >= summary.windowStart && q.date <= summary.windowEnd),
            )
          );
        }, "行情复核摘要与所选框架或观察日不符。"),
    )
    .min(1)
    .max(8),
});
export type FrameworkSnapshot = z.infer<typeof FRAMEWORK_SNAPSHOTS>["frameworks"][number];

export function describeFrameworks(rows: readonly FrameworkSnapshot[]) {
  return rows
    .map((r) => {
      if ("sectorCount" in r.summary) {
        return `${r.symbol} · 板块轮动 · ${r.asOf} · 规则 ${r.ruleVersion}。` + describeSector(r.summary);
      }
      if ("lastListedDay" in r.summary) {
        return `${r.symbol} · 龙虎榜披露 · ${r.asOf} · 规则 ${r.ruleVersion}。` + describeDragon(r.summary);
      }
      if ("units" in r.summary) {
        return `${r.symbol} · 海龟日线 ${r.variant ?? ""} · ${r.asOf} · 规则 ${r.ruleVersion}。` + describeTurtle(r.summary);
      }
      if ("methodId" in r.summary) {
        const p = r.summary;
        const at = (q: typeof p.first) => (q ? `${q.date} 收盘 ${q.close} 元` : "缺少报价");
        const change = p.changePct === null ? "尚无区间涨跌" : `区间涨跌 ${p.changePct.toFixed(2)}%`;
        return (
          `${r.symbol} · 行情证据复核 · ${p.windowStart} 至 ${p.windowEnd}。` +
          `${p.observations} 个观察日中有 ${p.counts.bars} 根未复权日线，首末报价为 ${at(p.first)}、${at(p.last)}，${change}。` +
          `来源 ${p.priceSource}，缺失收盘 ${p.missingCloses}，停牌 ${p.suspendedSessions.length} 日。`
        );
      }
      const c = r.summary.counts;
      const stroke = r.summary.strokeStructureCounts;
      const statuses = r.summary.statuses;
      const statusLabels: Record<string, string> = {
        confirmed: "已确认",
        forming: "形成中",
        candidate: "候选",
        unresolved: "待裁决",
        interrupted: "已中断",
      };
      const groups = { strokes: "笔", segments: "线段", centers: "中枢", moves: "走势" };
      const geometry = Object.entries(groups)
        .filter(([key]) => typeof c[key] === "number")
        .map(([key, name]) => {
          const states = Object.entries(statuses?.[key] ?? {})
            .map(([status, n]) => `${statusLabels[status] ?? status} ${n}`)
            .join("、");
          return `${name} ${c[key]}${states ? `（${states}）` : ""}`;
        })
        .join("、");
      return (
        `${r.symbol} · ${r.samplingPeriod} · T0 ${r.t0}，观察日 ${r.asOf}。` +
        `规则 ${r.ruleVersion}，共 ${c.bars ?? 0} 根行情。结构对象（含候选）${geometry || "未记录"}。` +
        (stroke ? ` 按笔重叠另计中枢 ${stroke.centers}、走势 ${stroke.moves}。` : "") +
        (r.lastMinuteEndAt
          ? ` 最后一分钟结束于 ${r.lastMinuteEndAt}，数据覆盖状态为 ${r.coverage?.status ?? "未记录"}。`
          : "") +
        (r.hasInternalGaps
          ? ` 已观察区间内缺 ${r.internalMissingSlotCount} 个交易分钟，结构按连续区间计算。`
          : "")
      );
    })
    .join("\n");
}

export function frameworkSnapshotsTool(rows: FrameworkSnapshot[], symbol: string) {
  return defineTool({
    name: "read_framework_snapshots",
    kind: "data",
    parallelSafe: true,
    description: "读取本轮研究冻结的全部框架观察，含实际数据截止日、规则、版本以及结构对象数量。",
    input: z.strictObject({}),
    output: FRAMEWORK_SNAPSHOTS,
    async run() {
      const payload = FRAMEWORK_SNAPSHOTS.parse({ frameworks: rows });
      return {
        payload,
        provenance: {
          source: "本轮冻结的研究框架观察",
          subject: symbol,
          as_of: rows
            .map((r) => r.asOf)
            .sort()
            .at(-1)!,
        },
        summary: describeFrameworks(payload.frameworks),
      };
    },
  });
}

import { z } from "zod";
import { defineTool } from "./tool.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const counts = z.record(z.string(), z.number().int().nonnegative());
export const FRAMEWORK_SNAPSHOTS = z.object({
  frameworks: z
    .array(
      z.object({
        instanceId: digest,
        stateId: digest,
        observationId: digest,
        frameworkId: z.string(),
        symbol: z.string(),
        samplingPeriod: z.string(),
        asOf: z.iso.date(),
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
        summary: z.object({
          counts,
          statuses: z.record(z.string(), counts).optional(),
          strokeStructureCounts: counts.optional(),
        }),
      }),
    )
    .min(1)
    .max(8),
});
export type FrameworkSnapshot = z.infer<typeof FRAMEWORK_SNAPSHOTS>["frameworks"][number];

export function describeFrameworks(rows: readonly FrameworkSnapshot[]) {
  return rows
    .map((r) => {
      const c = r.summary.counts;
      const stroke = r.summary.strokeStructureCounts;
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
          const states = Object.entries(r.summary.statuses?.[key] ?? {})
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

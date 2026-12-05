import { z } from "zod";
import { afterTrigger, type AutomaticTrigger } from "./automatic-trigger.js";
import type { FrameworkSnapshot } from "./framework-snapshots.js";
import { sectorDay, sectorSource } from "./sector-observation.js";
import { defineTool } from "./tool.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const instant = z.iso.datetime({ offset: true });
const sector = z.object({ code: z.string().min(1), name: z.string().min(1) });
const value = z.number().nullable();
const column = z.array(value).length(31);
const identity = {
  symbol: z.string(),
  stateId: digest,
  observationId: digest,
  dataVersion: z.string().min(1),
  source: z.string().min(1),
  availableAt: instant,
  sourceRetrievedAt: instant,
  asOf: z.iso.date(),
  sourceRef: sectorSource,
};
const daily = sectorDay.extend({ pct: column, amount: column, close: column });
const packet = z.object({
  ...identity,
  sectors: z.array(sector).length(31),
  rows: z.array(daily).nonempty(),
});
export type FrozenRotation = z.infer<typeof packet>;

export function checkedRotation(
  input: FrozenRotation | undefined,
  headers: readonly FrameworkSnapshot[],
  symbol: string,
  trigger?: AutomaticTrigger,
) {
  const signal = trigger?.signal;
  const ref =
    signal?.sourceRef.frameworkId === "sector-rotation"
      ? { ...signal.sourceRef, asOf: signal.tradeDate, observationId: trigger?.sourceObservationId }
      : headers.find((h) => h.frameworkId === "sector-rotation");
  if (!ref && !input) return;
  if (!ref || !input) throw new Error("本轮选定的板块轮动观察与冻结行情不一致。");
  const p = packet.parse(input);
  if (signal?.sourceRef.frameworkId === "sector-rotation" && signal.operation !== "withdrawn") {
    const fact = signal.after;
    const previous = p.rows.at(-2),
      current = p.rows.at(-1);
    if (
      !fact ||
      !("previousRank" in fact) ||
      previous?.industryCode !== fact.industryCode ||
      current?.industryCode !== fact.industryCode ||
      current.industryPct !== fact.industryPct ||
      current.rank !== fact.rank ||
      previous.rank !== fact.previousRank
    ) {
      throw new Error("行业进出前五的信号与冻结行情的前后两次排名不符。");
    }
  }
  const attached = headers.find((h) => h.observationId === p.observationId);
  if (
    attached &&
    (!("sectorCount" in attached.summary) ||
      p.sourceRef.receiptId !== attached.summary.sourceRef.receiptId ||
      p.sourceRef.dataVersion !== attached.summary.sourceRef.dataVersion ||
      p.rows.length !== attached.summary.sessionCount ||
      JSON.stringify(sectorDay.parse(attached.summary)) !== JSON.stringify(sectorDay.parse(p.rows.at(-1))))
  ) {
    throw new Error("板块轮动行情截面与本轮摘要或来源回执不符。");
  }
  if (
    p.symbol !== symbol ||
    p.stateId !== ref.stateId ||
    p.observationId !== ref.observationId ||
    p.asOf !== ref.asOf ||
    p.dataVersion !== ref.dataVersion ||
    afterTrigger(p.sourceRetrievedAt, p.availableAt) ||
    (ref.sourceRetrievedAt &&
      (afterTrigger(p.sourceRetrievedAt, ref.sourceRetrievedAt) ||
        afterTrigger(ref.sourceRetrievedAt, p.sourceRetrievedAt))) ||
    (signal && afterTrigger(p.availableAt, signal.knownAt)) ||
    new Set(p.sectors.map((s) => s.code)).size !== p.sectors.length ||
    p.rows.at(-1)?.date !== p.asOf ||
    p.rows.some((r, i) => i > 0 && r.date <= p.rows[i - 1]!.date)
  ) {
    throw new Error("板块轮动观察的股票、交易日、知识时刻或来源版本不符。");
  }
}

export function frozenRotationTool(p: FrozenRotation) {
  return defineTool({
    name: "read_frozen_sector_rotation",
    kind: "data",
    parallelSafe: true,
    description:
      "读取本轮冻结的申万一级行业截面。按日期核对个股归属、排名、行业与沪深300的相对收益及全部行业原始行情。默认观察日。",
    input: z.strictObject({ date: z.iso.date().optional() }),
    output: z.object({
      ...identity,
      day: sectorDay,
      amountUnit: z.literal("万元"),
      sectors: z.array(sector.extend({ pct: value, amount: value, close: value })),
    }),
    async run({ date = p.asOf }) {
      const row = p.rows.find((r) => r.date === date);
      if (!row) throw new Error("所查交易日不在本轮冻结的轮动窗口内。");
      const { rows: _rows, sectors, ...ref } = p;
      return {
        payload: {
          ...ref,
          day: sectorDay.parse(row),
          amountUnit: "万元" as const,
          sectors: sectors.map((s, i) => ({
            ...s,
            pct: row.pct[i]!,
            amount: row.amount[i]!,
            close: row.close[i]!,
          })),
        },
        summary: `${date} 行业归属 ${row.industryName ?? "未知"}，${row.rankedCount}/${sectors.length} 个行业有涨跌幅。`,
        provenance: { subject: p.symbol, source: p.source, as_of: date, captured_at: p.sourceRetrievedAt },
      };
    },
  });
}

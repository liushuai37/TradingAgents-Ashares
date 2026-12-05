import { z } from "zod";

export const sectorKinds = { sectorTopEntry: "所属行业进入前五", sectorTopExit: "所属行业退出前五" };
const position = z.int().min(1).max(31);
const price = z.number().nullable();
const code = z.string().min(1);
export const sectorSource = z.object({
  kind: z.literal("market"),
  receiptId: z.string().min(1),
  dataVersion: z.string().min(1),
  calendar: z.literal("SSE").optional(),
  classification: z.literal("SW2021").optional(),
  membershipSource: z.literal("index_member_all").optional(),
});
export const sectorEvent = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["sectorTopEntry", "sectorTopExit"]),
    date: z.iso.date(),
    direction: z.enum(["bullish", "bearish"]),
    industryCode: code,
    industryName: z.string(),
    rank: position,
    previousRank: position,
    industryPct: z.number(),
  })
  .refine((e) =>
    e.kind === "sectorTopEntry"
      ? e.direction === "bullish" && e.previousRank > 5 && e.rank <= 5
      : e.direction === "bearish" && e.previousRank <= 5 && e.rank > 5,
  );
export const sectorDay = z.object({
  date: z.iso.date(),
  coverage: z.enum(["complete", "partial", "membership_missing", "membership_ambiguous"]),
  industryCodes: z.array(code),
  industryCode: code.nullable(),
  industryName: z.string().nullable(),
  rank: position.nullable(),
  rankedCount: z.int().min(0).max(31),
  top: z.array(z.int().min(0).max(30)).max(5),
  inTopFive: z.boolean().nullable(),
  industryPct: price,
  industryClose: price,
  benchmarkClose: price,
  benchmarkPct: price,
  relativePp: price,
});
export const sectorSummary = sectorDay.extend({
  sessionCount: z.int().positive(),
  sectorCount: z.literal(31),
  benchmark: z.literal("000300.SH"),
  sourceRef: sectorSource,
});

export function describeSector(s: z.infer<typeof sectorSummary>) {
  const pct = (p: number | null, unit: string) => (p === null ? "未知" : p.toFixed(2) + unit);
  const coverage = {
    complete: "完整截面",
    partial: "行业行情不完整",
    membership_missing: "行业归属缺失",
    membership_ambiguous: "行业归属有歧义",
  }[s.coverage];
  const rank =
    s.rank === null ? "排名未知" : `涨跌幅排名第 ${s.rank}，${s.inTopFive ? "位列前五" : "处于前五以外"}`;
  return `${coverage}，当日有 ${s.rankedCount}/${s.sectorCount} 个行业可比较。历史行业为 ${s.industryName ?? "未知"}（${s.industryCode ?? "未知"}），${rank}。行业涨跌 ${pct(s.industryPct, "%")}，沪深 300 涨跌 ${pct(s.benchmarkPct, "%")}，行业相对沪深 300 为 ${pct(s.relativePp, " 个百分点")}。`;
}

export function describeSectorEvent(e: z.infer<typeof sectorEvent>) {
  return `${e.industryName}（${e.industryCode}）${sectorKinds[e.kind]}，涨跌幅排名从第 ${e.previousRank} 到第 ${e.rank}，当日行业涨跌 ${e.industryPct.toFixed(2)}%`;
}

import { z } from "zod";

// Monetary fields in a single disclosure reason are denominated in CNY.
const amount = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/)
  .nullable();
const reason = z.object({
  reason: z.string(),
  buy: amount,
  sell: amount,
  net: amount,
  buyLeader: z.string().nullable(),
  sellLeader: z.string().nullable(),
  seatBuyPct: z.number().min(0).max(100).nullable(),
  seatSellPct: z.number().min(0).max(100).nullable(),
});
const seatCoverage = z.enum(["available", "unavailable", "empty", "not_applicable"]);
const listing = z.object({
  date: z.iso.date(),
  streak: z.int().nonnegative().nullable(),
  streakAtLeast: z.int().nonnegative(),
  seatCoverage,
  reasonCount: z.int().nonnegative(),
  reasons: z.array(reason).max(10),
});
export const dragonSummary = z
  .object({
    coverage: z.enum(["listed", "not_listed"]),
    listedDays: z.int().nonnegative(),
    sessionCount: z.int().positive(),
    lastListedDay: z.iso.date().nullable(),
    lastListedObservation: listing.nullable(),
  })
  .refine(
    (p) =>
      p.listedDays <= p.sessionCount &&
      p.listedDays > 0 === !!p.lastListedDay &&
      (p.lastListedObservation?.date ?? null) === p.lastListedDay,
  );

export const dragonEvent = z.object({
  id: z.string().min(1),
  date: z.iso.date(),
  kind: z.literal("dragonListing"),
  direction: z.enum(["bullish", "bearish", "neutral"]),
  reasons: z.array(reason),
  seatCoverage,
  proofDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export function describeDragonEvent(value: z.infer<typeof dragonEvent>) {
  return value.reasons
    .slice(0, 10)
    .map((r) => r.reason + (r.net === null ? "（榜单净买入未知）" : `（该原因榜单净买入 ${r.net} 元）`))
    .join("、");
}
export function describeDragon(summary: z.infer<typeof dragonSummary>) {
  const last = summary.lastListedObservation;
  const coverage = `已覆盖 ${summary.sessionCount} 个交易日，${summary.listedDays} 日上榜。观察日${summary.coverage === "listed" ? "有上榜披露" : "查无上榜记录"}。`;
  if (!last) return coverage;
  const seats = {
    available: "已取得",
    unavailable: "不可用",
    empty: "已查询，返回零行",
    not_applicable: "不适用",
  };
  const details = last.reasons.map((r) => {
    const pct = (v: number | null) => (v === null ? "未知" : v.toFixed(2) + "%");
    return `${r.reason}：净买入 ${r.net ?? "未知"} 元，最大买方席位 ${r.buyLeader ?? "未确定"}（${pct(r.seatBuyPct)}），最大卖方席位 ${r.sellLeader ?? "未确定"}（${pct(r.seatSellPct)}）。`;
  });
  return (
    coverage +
    `最近上榜 ${last.date}，连续上榜${last.streak === null ? "至少 " + last.streakAtLeast : last.streak} 日，席位资料${seats[last.seatCoverage]}。` +
    `展示 ${last.reasons.length}/${last.reasonCount} 个上榜原因。占比以该原因已披露的同侧席位金额为分母。` +
    details.join("")
  );
}

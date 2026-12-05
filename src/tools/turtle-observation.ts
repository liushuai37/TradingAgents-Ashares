import { z } from "zod";

export const turtleKinds = { turtleEntry: "海龟入场", turtleAdd: "海龟加仓", turtleExit: "海龟退出" };
const reasons = {
  channel_breakout: "突破入场通道",
  half_atr_add: "达到半个 N 加仓阈值",
  channel_exit: "跌破退出通道",
  protective_stop: "触及保护性退出阈值",
};
const statuses = { warmup: "指标预热", observed: "已观察", suspended: "停牌", gap: "行情缺口" };
const units = z.int().min(0).max(4);
const price = z.number().positive().nullable();
// Transport the archived calculation. Rule execution and replay belong to the framework provider.
export const turtleEvent = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum(["turtleEntry", "turtleAdd", "turtleExit"]),
  date: z.iso.date(),
  reason: z.enum(["channel_breakout", "half_atr_add", "channel_exit", "protective_stop"]),
  unitsBefore: units,
  unitsAfter: units,
  price: z.number().positive(),
  status: z.literal("confirmed"),
});
export const turtleSummary = z.object({
  status: z.enum(["warmup", "observed", "suspended", "gap"]),
  tradeDate: z.iso.date(),
  lastQuoteDate: z.iso.date().nullable().optional(),
  rawClose: price,
  adjustedClose: price,
  atr: z.number().nonnegative().nullable(),
  priorAtr: z.number().nonnegative().nullable(),
  entryHigh: price,
  exitLow: price,
  units: units.nullable(),
  entryPrice: price,
  entryAtr: z.number().nonnegative().nullable(),
  lastUnitPrice: price,
  nextAddPrice: price,
  stopPrice: z.number().nullable(),
  events: z.array(turtleEvent),
  counts: z.object({ bars: z.int().nonnegative() }),
  priceBasis: z.literal("hfq:raw*adj_factor"),
});

export function describeTurtleEvent(event: z.infer<typeof turtleEvent>) {
  return `${turtleKinds[event.kind]}（${reasons[event.reason]}），后复权价 ${event.price}，假设单位 ${event.unitsBefore} → ${event.unitsAfter}，事件 ${event.id}`;
}

export function describeTurtle(summary: z.infer<typeof turtleSummary>) {
  const value = (n: number | null) => n ?? "未知";
  const events = summary.events.map(describeTurtleEvent);
  return [
    `${statuses[summary.status]}，共 ${summary.counts.bars} 根行情。未复权收盘 ${value(summary.rawClose)}，后复权收盘 ${value(summary.adjustedClose)}。`,
    `入场上轨 ${value(summary.entryHigh)}，退出下轨 ${value(summary.exitLow)}，前一日 ATR ${value(summary.priorAtr)}，当日 ATR ${value(summary.atr)}，入场冻结 N ${value(summary.entryAtr)}。`,
    `假设单位 ${value(summary.units)}，入场价 ${value(summary.entryPrice)}，最近单位价格 ${value(summary.lastUnitPrice)}，下次加仓价 ${value(summary.nextAddPrice)}，保护性退出价 ${value(summary.stopPrice)}。`,
    events.length ? events.join("。") : "本日无已留存策略事件。",
    ...(summary.lastQuoteDate && summary.lastQuoteDate !== summary.tradeDate ? [`最近有效报价日 ${summary.lastQuoteDate}。`] : []),
  ].join(" ");
}

import { z } from "zod";
import { isCalendarDate } from "../../contracts/dates.js";

const calendarDate = z.string().refine(isCalendarDate);
const querySchema = z.object({
  mode: z.enum(["offline", "tushare"]),
  from: calendarDate,
  asOf: calendarDate,
});
const sectorSchema = z.object({ code: z.string(), name: z.string() });
const value = z.number().nullable();
const raw = z.object({
  date: calendarDate,
  pct: z.array(value),
  close: z.array(value),
  amount: z.array(value),
});
const rankedDay = raw.extend({
  top: z.array(z.number().int().nonnegative()),
  rankedCount: z.number().int().nonnegative(),
  replacementPct: value,
  rankCorrelation: value,
  dispersionPp: value,
  forward1Pct: value,
  forward5Pct: value,
});
export const ROTATION = z.object({
  query: querySchema,
  source: z.string(),
  sectors: z.array(sectorSchema),
  days: z.array(rankedDay),
  notes: z.array(z.string()),
});
export type RotationQuery = z.infer<typeof querySchema>;
export type RotationResult = z.infer<typeof ROTATION>;
export type RotationMarket = { sectors: RotationResult["sectors"]; days: z.infer<typeof raw>[] };

function rankedIndices(pct: (number | null)[]) {
  return pct
    .flatMap((n, i) => (n === null ? [] : [i]))
    .sort((a, b) => Number(pct[b]) - Number(pct[a]) || a - b);
}

// Average rank at ties, aligned with the sector columns.
function midranks(pct: (number | null)[], order: number[]) {
  const ranked = new Array<number>(order.length);
  let i = 0;
  while (i < order.length) {
    let end = i + 1;
    const v = pct[order[i]!];
    while (end < order.length && pct[order[end]!] === v) end++;
    for (let j = i; j < end; j++) ranked[order[j]!] = (i + end + 1) / 2;
    i = end;
  }
  return ranked;
}

function correlation(x: number[], y: number[]) {
  const mean = (x.length + 1) / 2;
  let xy = 0,
    xx = 0,
    yy = 0;
  for (let i = 0; i < x.length; i++) {
    const a = x[i]! - mean,
      b = y[i]! - mean;
    xy += a * b;
    xx += a * a;
    yy += b * b;
  }
  return xx && yy ? Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy))) : null;
}

function forward(top: number[], closes: (number | null)[], end?: (number | null)[]) {
  if (!top.length || !end) return null;
  let total = 0;
  for (const i of top) {
    const first = closes[i],
      last = end[i];
    if (!first || !last) return null;
    total += (last / first - 1) * 100;
  }
  return total / top.length;
}

function crossSection(pct: (number | null)[]) {
  const order = rankedIndices(pct);
  const full = order.length === pct.length && order.length >= 5;
  return {
    rankedCount: order.length,
    top: full ? order.slice(0, 5) : [],
    dispersionPp: full ? Number(pct[order[0]!]) - Number(pct[order.at(-1)!]) : null,
    ranks: full ? midranks(pct, order) : null,
  };
}
function replacementPct(top: number[], previous?: number[]) {
  if (!top.length || !previous?.length) return null;
  return (top.filter((index) => !previous.includes(index)).length / top.length) * 100;
}

export function calculateRotation(query: RotationQuery, market: RotationMarket): RotationResult {
  const { sectors, days } = market;
  const ranked = days.map((day) => crossSection(day.pct));
  return {
    query,
    sectors,
    source: query.mode === "offline" ? "离线合成样本" : "Tushare",
    days: days.map((raw, i) => {
      const { ranks, top, rankedCount, dispersionPp } = ranked[i]!;
      const previous = ranked[i - 1];
      return {
        ...raw,
        top,
        rankedCount,
        dispersionPp,
        replacementPct: replacementPct(top, previous?.top),
        rankCorrelation: ranks && previous?.ranks ? correlation(previous.ranks, ranks) : null,
        forward1Pct: forward(top, raw.close, days[i + 1]?.close),
        forward5Pct: forward(top, raw.close, days[i + 5]?.close),
      };
    }),
    notes: [
      query.mode === "offline"
        ? "七个行业的合成行情，仅供演示。"
        : "申万2021版一级行业。代码来自 index_classify，收盘点位、涨跌幅和成交额来自 sw_daily，交易日期来自上交所 trade_cal。历史行情按本次供应商返回值保存，后续可能修订。",
      "按当日涨跌幅降序选取前五。同幅按指数代码升序。任一行业涨跌幅缺失时，保留各行业原始值，完整排名统计留空。",
      "前五更换率为相较前一交易日新入榜的行业数除以五。排名相关性采用 Spearman 系数，同幅取平均名次；各行业同幅时系数无定义。行业分化为最高与最低行业涨跌幅之差。",
      "连续入榜按查询窗口内可核实的相邻交易日计数。成交占比为行业成交额除以当日全部所列行业的成交额，单位均为万元。缺项或总额为零时占比留空。",
      "后续1日、5日表现为当日前五行业从当日收盘到指定交易日收盘的等权平均涨跌幅。仅回顾截至查询日已到期且收盘点位齐全的组别。",
    ],
  };
}
function streak(result: RotationResult, dateIndex: number, sectorIndex: number) {
  let i = dateIndex;
  while (i >= 0 && result.days[i]!.top.includes(sectorIndex)) i--;
  return dateIndex - i;
}
export function rotationDetails(result: RotationResult, dateIndex: number) {
  const day = result.days[dateIndex]!;
  const order = rankedIndices(day.pct);
  const total = day.amount.every((n) => n !== null)
    ? day.amount.reduce<number>((sum, n) => sum + Number(n), 0)
    : null;
  return [...order, ...day.pct.flatMap((n, i) => (n === null ? [i] : []))].map((i, position) => ({
    ...result.sectors[i]!,
    rank: day.top.length ? position + 1 : null,
    pct: day.pct[i]!,
    close: day.close[i]!,
    amount: day.amount[i]!,
    sharePct: total ? (Number(day.amount[i]) / total) * 100 : null,
    streak: day.top.length ? streak(result, dateIndex, i) : null,
  }));
}

function metric(n: number | null, suffix = "") {
  return n === null ? "缺失" : n.toFixed(2) + suffix;
}
export function rotationObservation(result: RotationResult) {
  const latest = result.days.at(-1)!;
  const top = latest.top.map((i) => result.sectors[i]!.name + " " + metric(latest.pct[i]!, "%")).join("、");
  const leader = rotationDetails(result, result.days.length - 1)[0];
  const detail =
    leader && top
      ? `${leader.name}在窗口内已连续${leader.streak}个交易日入榜，行业成交占比 ${metric(leader.sharePct, "%")}。`
      : "";
  const reviews = ([1, 5] as const).map((horizon) => {
    const key = horizon === 1 ? "forward1Pct" : "forward5Pct";
    const matured = result.days.findLast((d) => d[key] !== null);
    return matured
      ? `${matured.date} 当日前五等权后续${horizon}日表现 ${metric(matured[key], "%")}。`
      : `窗口内尚无可核实的${horizon}日回顾。`;
  });
  return `${result.source}，申万一级行业轮动，${result.query.from} 至 ${result.query.asOf}。末个交易日 ${latest.date}，有效行业 ${latest.rankedCount}/${result.sectors.length}；前五：${top || "覆盖不足"}。前五更换率 ${metric(latest.replacementPct, "%")}，排名相关系数 ${metric(latest.rankCorrelation)}，行业分化 ${metric(latest.dispersionPp, " 个百分点")}。${detail}${reviews.join("")}`;
}

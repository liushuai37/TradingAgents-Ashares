import { isCalendarDate } from "../contracts/dates.js";
import {
  type MethodBar,
  type MethodInput,
  type Overlay,
  resultHeader,
  type Signal,
  visibleBars,
} from "./contract.js";

type Row = Record<string, unknown>;
type Known = { date: string; available: string; reason: string; row: Row };
export type DragonInput = MethodInput & {
  missingSeatDays?: readonly string[];
  disclosures: readonly Row[] | null;
  seats: readonly Row[] | null;
  tradingDays?: readonly string[];
};
function iso(value: unknown) {
  const text = typeof value === "string" ? value : "";
  const date = text.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  if (!isCalendarDate(date)) throw Error("龙虎榜日期字段无效。");
  return date;
}
function knownRows(rows: readonly Row[] | null, input: DragonInput) {
  const known: Known[] = [];
  for (const row of rows ?? []) {
    if (row.ts_code !== input.symbol) continue;
    const date = iso(row.trade_date),
      available = iso(row.available_date ?? row.trade_date);
    if (available < date) throw Error("龙虎榜披露时间早于榜单日期。");
    if (available <= input.asOf)
      known.push({ date, available, reason: String(row.reason ?? "").trim(), row });
  }
  return known;
}
function amount(raw: unknown) {
  if (typeof raw !== "number" && !(typeof raw === "string" && raw.trim().length > 0)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
function commonAmount(rows: Known[], column: string) {
  const values = rows.map((item) => amount(item.row[column]));
  return values.every((v) => v === values[0]) ? (values[0] ?? null) : null;
}
function concentration(rows: Known[], side: "0" | "1") {
  if (rows.some(({ row }) => !["0", "1"].includes(String(row.side)))) return { leader: null, share: null };
  const entries = rows.filter((r) => String(r.row.side) === side);
  const seen = new Set<string>();
  let sum = 0,
    largest = -1;
  let leader: string | null = null;
  for (const { row } of entries) {
    const name = typeof row.exalter === "string" ? row.exalter.trim() : "";
    const key = JSON.stringify([name, amount(row.buy), amount(row.sell), amount(row.net_buy)]);
    // Identical rows may represent a repeated record or two indistinguishable seats.
    if (seen.has(key)) return { leader: null, share: null };
    seen.add(key);
    const value = amount(side === "0" ? row.buy : row.sell);
    if (value === null || value < 0) return { leader: null, share: null };
    sum += value;
    if (value === largest) leader = null;
    if (value > largest) {
      largest = value;
      leader = name || null;
    }
  }
  return sum > 0 ? { leader, share: (100 * largest) / sum } : { leader: null, share: null };
}
function reasonDetail(reason: string, items: Known[], seats: Known[]) {
  const matching = reason ? seats.filter((s) => s.reason === reason) : [];
  const buySide = concentration(matching, "0"),
    sellSide = concentration(matching, "1");
  return {
    reason: reason || "原因未披露",
    buy: commonAmount(items, "l_buy"),
    sell: commonAmount(items, "l_sell"),
    net: commonAmount(items, "net_amount"),
    buyLeader: buySide.leader,
    seatBuyPct: buySide.share,
    sellLeader: sellSide.leader,
    seatSellPct: sellSide.share,
  };
}
function groupBy<T>(rows: T[], key: (value: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of rows) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}
function sessions(input: DragonInput, bars: readonly MethodBar[]) {
  if (!input.tradingDays) return bars.map((b) => b.date);
  const dates = input.tradingDays.map(iso).filter((d) => d <= input.asOf);
  if (dates.some((d, i) => i > 0 && d <= dates[i - 1]!)) throw Error("交易日历必须唯一且递增。");
  return dates;
}
function laterClose(
  horizon: 1 | 5,
  index: number,
  days: string[],
  closes: Map<string, number | null>,
  date: string,
) {
  const endpoint = index >= 0 ? days[index + horizon] : undefined;
  const start = closes.get(date),
    end = endpoint ? closes.get(endpoint) : null;
  return { horizon, date: endpoint ?? null, changePct: start && end ? 100 * (end / start - 1) : null };
}
function firstDisclosure(rows: Known[]) {
  const confirmedAt = rows.reduce(
    (first, r) => (r.available < first ? r.available : first),
    rows[0]!.available,
  );
  const amounts = rows.filter((r) => r.available === confirmedAt).map((r) => amount(r.row.net_amount));
  if (amounts.every((n) => n !== null && n > 0))
    return { confirmedAt, direction: "bullish" as const, label: "披露净买入" };
  if (amounts.every((n) => n !== null && n < 0))
    return { confirmedAt, direction: "bearish" as const, label: "披露净卖出" };
  return { confirmedAt, direction: "neutral" as const, label: "龙虎榜上榜披露" };
}
function disclosedEvents(input: DragonInput) {
  const bars = visibleBars(input),
    days = sessions(input, bars);
  const closes = new Map(bars.map((b) => [b.date, b.close]));
  const groups = groupBy(knownRows(input.disclosures, input), (r) => r.date);
  const seatDays = groupBy(knownRows(input.seats, input), (r) => r.date);
  const missingSeatDays = [
    ...new Set((input.missingSeatDays ?? []).map(iso).filter((d) => d <= input.asOf)),
  ].sort();
  for (const date of missingSeatDays) seatDays.delete(date);
  const overlays: Overlay[] = [],
    signals: Signal[] = [];
  let streak = 0,
    prev = -2;
  const events = [...groups.keys()].sort().map((date) => {
    const rows = groups.get(date)!;
    const { confirmedAt, direction, label } = firstDisclosure(rows);
    const id = "list-" + date;
    const price = closes.get(date);
    if (price)
      overlays.push({
        id,
        kind: "point",
        label,
        points: [{ date, price }],
        confirmedAt,
        evidenceIds: input.evidenceIds,
      });
    signals.push({
      id,
      label,
      date,
      confirmedAt,
      direction,
      invalidation: "披露更正、撤回或后续榜单方向不再一致时应重新核对。",
      evidenceIds: input.evidenceIds,
    });
    const index = days.indexOf(date);
    streak = prev >= 0 && index === prev + 1 ? streak + 1 : 1;
    prev = index;
    const byReason = groupBy(rows, (r) => r.reason);
    const reasons = [...byReason.keys()]
      .sort()
      .map((reason) => reasonDetail(reason, byReason.get(reason)!, seatDays.get(date) ?? []));
    return {
      date,
      confirmedAt,
      reasons,
      streak: index >= 0 ? streak : null,
      followUp: ([1, 5] as const).map((h) => laterClose(h, index, days, closes, date)),
    };
  });
  return { events, overlays, signals, missingSeatDays };
}
export function analyzeDragon(input: DragonInput) {
  const { events, overlays, signals, missingSeatDays } = disclosedEvents(input);
  const scope = input.tradingDays ? "交易日历" : "个股有日线记录的日期";
  const status =
    input.disclosures === null
      ? "榜单覆盖未知"
      : events.length
        ? `样本内有 ${events.length} 个披露日`
        : "在已查询样本内未见该证券上榜";
  return {
    ...resultHeader("dragon-tiger", input),
    overlays,
    signals,
    summary: `${input.symbol} 截至 ${input.asOf}，${status}。`,
    notes: [
      `按盘后口径读取榜单；连续计数和后续第 1、5 个观察日按${scope}计算。样本左端之前的连续次数未知，缺失端点保留空值。`,
      "同日各上榜原因单列。集中度是同原因、同侧最大单条席位金额占该侧已披露金额的比例。席位名称和金额完全相同、无法区分记录时，该侧集中度保留空值。",
      "后续变化是榜单日收盘至目标日收盘的价格涨跌，使用报告所示复权口径。披露方向仅表示首批可见榜单的净额方向。",
      ...(input.seats === null ? ["席位明细覆盖未知。"] : []),
      ...(missingSeatDays.length ? [`席位明细缺失日期：${missingSeatDays.join("、")}。`] : []),
    ],
    details: {
      calendarBasis: scope,
      disclosuresKnown: input.disclosures !== null,
      seatsKnown: input.seats !== null && missingSeatDays.length === 0,
      missingSeatDays,
      events,
    },
  };
}

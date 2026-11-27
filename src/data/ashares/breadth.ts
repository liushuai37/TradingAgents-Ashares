import { z } from "zod";
import { addDays, daysBetween, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { planDataset, TUSHARE_DATASETS } from "./catalog.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { SAMPLE } from "./sample.js";
import { instrumentCodes } from "./symbols.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

const day = z.string().refine(isCalendarDate);
const count = z.number().int().nonnegative();
const querySchema = z.object({ mode: z.enum(["offline", "tushare"]), from: day, asOf: day });
const statsSchema = z.object({
  quoted: count,
  advancing: count,
  declining: count,
  unchanged: count,
  missingChange: count,
  advancePct: z.number().min(0).max(100).nullable(),
  netAdvancing: z.number().int().nullable(),
  amountYi: z.number().nonnegative().nullable(),
  missingAmount: count,
});
export const BREADTH = z.object({
  query: querySchema,
  source: z.string(),
  points: z.array(z.object({ date: day, stats: statsSchema.nullable() })),
  notes: z.array(z.string()),
});
export type BreadthResult = z.infer<typeof BREADTH>;
export type BreadthQuery = z.infer<typeof querySchema>;
type Point = BreadthResult["points"][number];
type Options = TushareOptions & { signal?: AbortSignal };
type Row = Record<string, Cell>;
const fields = ["ts_code", "trade_date", "pct_chg", "amount"];
const dailyLimit = 6000;

function unavailable(detail: string) {
  return new DataError("unavailable", detail, { source: "Tushare" });
}
function counts() {
  return {
    quoted: 0,
    advancing: 0,
    declining: 0,
    unchanged: 0,
    missingChange: 0,
    amountThousands: 0,
    missingAmount: 0,
  };
}
function checkNumber(value: Cell | undefined) {
  if (value !== null && typeof value !== "number") throw unavailable("日线数值格式异常。");
  return value;
}
function countQuote(tally: ReturnType<typeof counts>, change: Cell | undefined, amount: Cell | undefined) {
  tally.quoted++;
  const pct = checkNumber(change);
  if (pct === null) tally.missingChange++;
  else if (pct > 0) tally.advancing++;
  else if (pct < 0) tally.declining++;
  else tally.unchanged++;
  const cash = checkNumber(amount);
  if (cash === null) tally.missingAmount++;
  else if (cash < 0) throw unavailable("日线成交额为负。");
  else tally.amountThousands += cash;
}
function finish(date: string, tally: ReturnType<typeof counts>): Point {
  if (!tally.quoted) return { date, stats: null };
  const { amountThousands, ...counts } = tally;
  const classified = counts.quoted - counts.missingChange;
  return {
    date,
    stats: {
      ...counts,
      advancePct: classified ? (counts.advancing * 100) / classified : null,
      netAdvancing: classified ? counts.advancing - counts.declining : null,
      amountYi: counts.missingAmount ? null : amountThousands / 100000,
    },
  };
}

function addRow(row: Row, stamp: string, seen: Set<string>, tally: ReturnType<typeof counts>) {
  const code = row.ts_code;
  if (typeof code !== "string" || !instrumentCodes.stock.test(code) || row.trade_date !== stamp)
    throw unavailable("日线证券代码或交易日期异常。");
  if (seen.has(code)) throw unavailable("日线分页中存在重复证券，无法确认当日覆盖。");
  seen.add(code);
  // The stock daily endpoint may also supply Shanghai and Shenzhen B shares.
  if (!/^(?:900\d{3}\.SH|200\d{3}\.SZ)$/.test(code)) countQuote(tally, row.pct_chg, row.amount);
}
async function tradingDay(date: string, options: Options) {
  const stamp = date.replaceAll("-", "");
  const tally = counts();
  const seen = new Set<string>();
  let promisedMore = false;
  for (let page = 0; page < 4; page++) {
    const params = { trade_date: stamp, limit: dailyLimit, offset: seen.size };
    const raw = await requestTushareTable("daily", params, fields, options, options.signal);
    const { records, more } = readTushareTable(raw, fields);
    if (promisedMore && !records.length) break;
    for (const row of records) addRow(row, stamp, seen, tally);
    if (!more && records.length < dailyLimit) return finish(date, tally);
    if (!records.length) break;
    promisedMore = more;
  }
  throw unavailable("日线分页不完整，无法统计市场广度。");
}
async function openDates(query: BreadthQuery, params: Record<string, string>, options: Options) {
  const columns = ["cal_date", "is_open"];
  const raw = await requestTushareTable(
    "trade_cal",
    params,
    TUSHARE_DATASETS.trade_cal.fields,
    options,
    options.signal,
  );
  const { records, more } = readTushareTable(raw, columns);
  const byDay = new Map(records.map(({ cal_date, is_open }) => [cal_date, is_open]));
  if (more || byDay.size !== records.length) throw unavailable("交易日历含重复或未取完的日期。");
  const dates: string[] = [];
  for (let date = query.from; date <= query.asOf; date = addDays(date, 1)) {
    const open = byDay.get(date.replaceAll("-", ""));
    if (open === 1 || open === "1") dates.push(date);
    else if (open !== 0 && open !== "0") throw unavailable("交易日历缺少日期或开市状态。");
  }
  return dates;
}
async function livePoints(query: BreadthQuery, params: Record<string, string>, options: Options) {
  const dates = await openDates(query, params, options);
  const points: Point[] = [];
  // A stock cross-section is thousands of rows. Bound concurrent downloads and release each day after aggregation.
  for (let i = 0; i < dates.length; i += 3)
    points.push(...(await Promise.all(dates.slice(i, i + 3).map((date) => tradingDay(date, options)))));
  return points;
}
function samplePoints(query: BreadthQuery) {
  const changes = [
    [1, -1, 2, 0, null],
    [-1, 1, 0, 2, 3],
    [-2, -1, 0, 1, -1],
    [2, 0, 1, -1, 1],
    [1, 2, 3, 4, 0],
  ];
  return SAMPLE.bars.flatMap(({ date }, i) => {
    if (date < query.from || date > query.asOf) return [];
    const tally = counts();
    changes[i]?.forEach((pct, j) => {
      countQuote(tally, pct, 10000 * (j + 1 + i));
    });
    return [finish(date, tally)];
  });
}

export async function queryBreadth(query: BreadthQuery, options: Options = {}): Promise<BreadthResult> {
  if (!querySchema.safeParse(query).success || daysBetween(query.from, query.asOf) > 30)
    throw new DataError("invalid", "请选择有效来源和日期，市场广度每次最多查询 31 个自然日。", {
      source: "市场广度",
    });
  const plan = planDataset("trade_cal", {
    from: query.from,
    to: query.asOf,
    asOf: query.asOf,
    symbol: "SSE",
  });
  const offline = query.mode === "offline";
  const source = offline ? "离线合成样本" : "Tushare";
  const points = offline ? samplePoints(query) : await livePoints(query, plan.params, options);
  if (!points.length)
    throw new DataError("no_data", offline ? "所选区间没有离线市场广度样本。" : "所选区间没有开市日。", {
      source,
    });
  return {
    query,
    source,
    points,
    notes: [
      offline
        ? "离线样本覆盖 2026-11-16 至 2026-11-20，每日包含五只证券的合成行情。"
        : "按上交所交易日历（trade_cal）逐日提取沪深北 A 股日线（daily）。历史覆盖取决于供应商当次返回记录，停牌无行情的证券不计入。",
      "上涨占比为上涨家数除以涨跌幅已知家数，净上涨为上涨家数减下跌家数。方向采用日线 pct_chg（相对除权昨收）。",
      "成交额按日线 amount 从千元换算为亿元，不含盘后成交额。任一已报价证券缺少金额时，当日总额留空。",
    ],
  };
}
function intervalChange(points: Point[]) {
  const observed = points.flatMap(({ date, stats }) =>
    stats?.advancePct != null ? [{ date, pct: stats.advancePct }] : [],
  );
  const first = observed[0];
  const last = observed.at(-1);
  if (!first || !last || first.date === last.date) return "";
  return `上涨占比从 ${first.date} 的 ${first.pct.toFixed(2)}% 变为 ${last.date} 的 ${last.pct.toFixed(2)}%，变化 ${(last.pct - first.pct).toFixed(2)} 个百分点。`;
}
export function breadthObservation(result: BreadthResult) {
  const context = `${intervalChange(result.points)}数据来源：${result.source}。`;
  const latest = result.points.at(-1);
  if (!latest?.stats)
    return `${latest?.date ?? result.query.asOf} 缺少当日行情，无法判断当日市场广度。${context}`;
  const s = latest.stats;
  const ratio = s.advancePct === null ? "缺失" : `${s.advancePct.toFixed(2)}%`;
  const cash = s.amountYi === null ? "缺失" : `${s.amountYi.toFixed(2)} 亿元`;
  return `${latest.date} 共观测 ${s.quoted} 家，上涨 ${s.advancing} 家、下跌 ${s.declining} 家、平盘 ${s.unchanged} 家，涨跌缺失 ${s.missingChange} 家。上涨占比 ${ratio}，成交额 ${cash}。${context}`;
}

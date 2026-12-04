import { dayOf, isCalendarDate } from "../../src/contracts/dates";
import type { TUSHARE_DATASETS } from "../../src/data/ashares/catalog";
import type { DatasetQuery, DatasetResult } from "../../src/data/ashares/datasets";
import { CALENDAR_EXCHANGES, calendarExchange } from "../../src/data/ashares/exchanges";
import { instrumentCodes } from "../../src/data/ashares/symbols";
import type { ResearchInput } from "./task-data";

export type CatalogItem = (typeof TUSHARE_DATASETS)[keyof typeof TUSHARE_DATASETS] & { id: string };
export type QueryDraft = { symbol: string; asOf: string; from: string; limit: string };
export type QueryWindow = { asOf?: string; from?: string; limit?: number };

export function carryQueryWindow(
  previous: QueryWindow,
  kind: CatalogItem["window"],
  draft: QueryDraft,
  today: string,
): QueryWindow {
  const next = { ...previous };
  const limit = Number(draft.limit);
  if (Number.isInteger(limit) && limit > 0 && limit <= 200) next.limit = limit;
  if (kind === "current" || !isCalendarDate(draft.asOf) || draft.asOf > today) return next;
  next.asOf = draft.asOf;
  const from = kind === "single" ? previous.from : draft.from;
  if (from && isCalendarDate(from) && from <= draft.asOf) next.from = from;
  else delete next.from;
  return next;
}
export const dataApi = "/api/data/tushare";
export const symbolInputs = {
  stock: {
    label: "股票名称或代码",
    example: "000001.SZ",
    pattern: instrumentCodes.stock.source,
    hint: "请输入完整的 Tushare 沪深北股票代码，例如 000001.SZ",
  },
  index: {
    label: "指数名称或代码",
    example: "000300.SH",
    pattern: instrumentCodes.index.source,
    hint: "请输入完整的 Tushare 指数代码，例如 000300.SH 或 000012CNY030.CSI",
  },
  industry: {
    label: "申万指数名称或代码",
    example: "801780.SI",
    pattern: instrumentCodes.industry.source,
    hint: "六位申万指数代码，后接 .SI",
  },
  market: {
    label: "交易所",
    example: "SSE",
    pattern: "SSE|SZSE",
    hint: "请选择上交所或深交所",
  },
};

export function shanghaiToday(now = Date.now()) {
  return dayOf(new Date(now + 8 * 3600_000));
}

export function queryDraft(
  item: CatalogItem,
  params: URLSearchParams,
  today: string,
  lastSymbol?: string,
): QueryDraft {
  const asOf = item.window === "current" ? today : (params.get("asOf") ?? today);
  const preferred = params.get("run") === "1" ? undefined : lastSymbol;
  const symbol = (params.get("symbol") ?? preferred ?? symbolInputs[item.scope].example).trim().toUpperCase();
  return {
    symbol: item.scope === "market" ? (calendarExchange(symbol) ?? "") : symbol,
    asOf,
    from: params.get("from") ?? "",
    limit: params.get("limit") ?? "50",
  };
}

function querySymbol(scope: CatalogItem["scope"], raw: string) {
  const symbol = raw.trim().toUpperCase();
  const spec = symbolInputs[scope];
  if (!new RegExp(`^(?:${spec.pattern})$`).test(symbol)) throw new Error(spec.hint);
  return symbol;
}

function rangeDates(asOf: string, from: string) {
  if (!from) return { asOf };
  if (!isCalendarDate(from) || from > asOf) throw new Error("起始日须为有效日期，且不能晚于截止日。");
  return { asOf, from };
}

function dateWindow(kind: CatalogItem["window"], { asOf, from }: QueryDraft, today: string) {
  if (!isCalendarDate(asOf) || asOf > today) throw new Error("请填写有效的截止日，最晚可选上海当地今天。");
  if (kind === "current" && asOf !== today) throw new Error("此接口只提供上海当日快照，请重新查询。");
  if (kind === "current" || kind === "single") return { asOf, from: asOf };
  return rangeDates(asOf, from);
}

function rowLimit(value: string) {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("返回条数须为 1 到 200 的整数。");
  return limit;
}

export function queryParams(item: CatalogItem, draft: QueryDraft, today: string): DatasetQuery {
  const symbol = querySymbol(item.scope, draft.symbol);
  return {
    dataset: item.id,
    symbol,
    ...dateWindow(item.window, draft, today),
    limit: rowLimit(draft.limit),
  };
}

export function researchSeed(item: CatalogItem, result: DatasetResult, limit: number): ResearchInput {
  const exchange = item.scope === "market" ? calendarExchange(result.symbol) : undefined;
  const subject = exchange ? CALENDAR_EXCHANGES[exchange] : (result.symbol ?? item.label);
  return {
    mode: "tushare",
    symbol: item.scope === "stock" ? (result.symbol ?? "") : "",
    date: result.asOf,
    question: `请结合${subject}的${result.label}分析研究标的。使用 Tushare 的 ${result.dataset} 接口查询 ${result.from} 至 ${result.asOf} 的数据，最多 ${limit} 行，按原字段单位解释并引用证据。`,
  };
}

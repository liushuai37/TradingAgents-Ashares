import { isCalendarDate } from "../../src/contracts/dates";

export const collectionDatasets = {
  daily: "日线",
  adj_factor: "复权因子",
  suspend_d: "停复牌",
  minute: "盘中 1 分钟",
};
export const collectionResults = {
  all: "全部结果",
  success: "全部成功",
  failed: "含最终失败",
  unfinished: "含未结束",
};
export type CollectionDataset = keyof typeof collectionDatasets;
export type CollectionResult = keyof typeof collectionResults;
type Filter = { date: string; dataset: CollectionDataset; symbol: string; result: CollectionResult };

export function collectionFilter(hash: string, today: string): Filter {
  const params = new URLSearchParams(hash.slice(1));
  const date = params.get("date") ?? "";
  const dataset = params.get("dataset") ?? "";
  const symbol = (params.get("symbol") ?? "").trim().toUpperCase();
  const result = params.get("result") ?? "";
  return {
    date: isCalendarDate(date) && date <= today ? date : today,
    dataset: Object.hasOwn(collectionDatasets, dataset) ? (dataset as CollectionDataset) : "daily",
    symbol: /^(?:\d{1,6}|\d{6}\.(?:SH|SZ|BJ))$/.test(symbol) ? symbol : "",
    result: Object.hasOwn(collectionResults, result) ? (result as CollectionResult) : "all",
  };
}

export function collectionHref({
  date,
  dataset = "daily",
  symbol,
  result,
}: Partial<Filter> & { date: string }) {
  const params = new URLSearchParams({ view: "service-metrics", date, dataset });
  if (symbol) params.set("symbol", symbol);
  if (result && result !== "all") params.set("result", result);
  return `#${params}`;
}

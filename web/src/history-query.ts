import { api, statusText, type TaskStatus } from "./task-data";

export type HistoryFilters = { symbol: string; status: TaskStatus | ""; page: number };
export const pageSize = 30;
export const symbolPattern = String.raw`(?:A股市场|[0-9]{6}(?:\.(?:SH|SZ|BJ))?|T[0-9]{6}\.SH)`;

export function parseHistory(hash: string): HistoryFilters {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const status = params.get("status") ?? "";
  const page = Number(params.get("page"));
  return {
    symbol: (params.get("symbol") ?? "").trim().toUpperCase(),
    status: Object.hasOwn(statusText, status) ? (status as TaskStatus) : "",
    page: page >= 1 && Number.isSafeInteger(page) && Number.isSafeInteger((page - 1) * pageSize) ? page : 1,
  };
}
function addFilters(params: URLSearchParams, filters: HistoryFilters) {
  if (filters.symbol) params.set("symbol", filters.symbol);
  if (filters.status) params.set("status", filters.status);
  return params;
}
export function historyLocation(filters: HistoryFilters) {
  const params = addFilters(new URLSearchParams({ view: "history" }), filters);
  if (filters.page > 1) params.set("page", String(filters.page));
  return `#${params}`;
}
export function historyRequest(filters: HistoryFilters) {
  const params = new URLSearchParams({
    limit: String(pageSize + 1),
    offset: String((filters.page - 1) * pageSize),
  });
  return `${api}?${addFilters(params, filters)}`;
}

import { isCalendarDate } from "../../../src/contracts/dates";
import { shanghaiToday } from "../dataset-query";
import type { AccountMode } from "./cockpit-data";

export function stockScope(hash: string, today = shanghaiToday()) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const day = params.get("asOf") ?? today;
  const account = params.get("mode") ?? "tushare";
  const snapshot = params.get("snapshot") ?? "";
  const sourceSnapshot = params.get("sourceSnapshot") ?? "";
  const knownAt = params.get("knownAt") ?? (!snapshot && day < today ? day + "T23:59:59.999999+08:00" : "");
  let error = "";
  const digest = /^[a-f0-9]{64}$/;
  const instant = Date.parse(knownAt);
  if (!isCalendarDate(day) || day > today) error = "观察日期无效。";
  else if (account !== "offline" && account !== "tushare") error = "账户范围无效。";
  else if (
    params.has("knownAt") &&
    (!/(?:Z|[+-]\d\d:\d\d)$/.test(knownAt) ||
      !Number.isFinite(instant) ||
      !isCalendarDate(knownAt.slice(0, 10)) ||
      shanghaiToday(instant) < day ||
      instant > Date.now())
  )
    error = "知识截止时间无效。";
  else if (
    (params.has("snapshot") && !digest.test(snapshot)) ||
    (params.has("sourceSnapshot") && (!digest.test(sourceSnapshot) || snapshot))
  )
    error = "驾驶舱快照编号无效。";
  else if (
    sourceSnapshot &&
    (!params.has("knownAt") || !params.has("symbol") || shanghaiToday(instant) <= day)
  )
    error = "补采链接须包含个股与交易日之后的知识时点。";
  return {
    mode: (account === "offline" ? "offline" : "tushare") as AccountMode,
    asOf: day,
    knownAt,
    snapshot,
    sourceSnapshot,
    bounded: Boolean(knownAt || snapshot || sourceSnapshot || error),
    error,
  };
}
export type StockScope = ReturnType<typeof stockScope>;

export function sameInstant(left?: string | null, right?: string | null) {
  if (!left || !right) return false;
  // Date.parse compares milliseconds. Receipts in the same millisecond can straddle a publication.
  const fraction = (s: string) => (s.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/)?.[1] ?? "").padEnd(6, "0");
  return Date.parse(left) === Date.parse(right) && fraction(left) === fraction(right);
}

export function stockCockpitHref(scope: Pick<StockScope, "mode"> & Partial<StockScope>, symbol?: string) {
  const p = new URLSearchParams({ view: "monitor" });
  if (symbol) p.set("symbol", symbol);
  p.set("mode", scope.mode);
  if (scope.asOf) p.set("asOf", scope.asOf);
  if (scope.knownAt) p.set("knownAt", scope.knownAt);
  if (scope.snapshot) p.set("snapshot", scope.snapshot);
  if (scope.sourceSnapshot) p.set("sourceSnapshot", scope.sourceSnapshot);
  return "#" + p.toString();
}

export function publishCockpitUrl(hash: string) {
  window.history.replaceState(window.history.state, "", hash);
  window.dispatchEvent(new Event("cockpit-scope"));
}

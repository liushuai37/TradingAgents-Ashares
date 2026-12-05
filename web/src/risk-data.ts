import { isCalendarDate } from "../../src/contracts/dates";
import type { AccountMode } from "./cockpit/cockpit-data";

export type RiskCutoff = { asOf: string; knownAt: string };
export type RiskScope = { mode: AccountMode; symbol: string; strategy: string; cutoff?: RiskCutoff };
export type RiskRule = {
  id: string;
  revision: string;
  cycleId: string;
  sessionId: string | null;
  stopLoss: string | null;
  takeProfit: string | null;
  reason: string;
  recordedAt: string;
};
export type RiskQuote = {
  releaseId?: string | number;
  sourceEndpoint?: string;
  taskId?: string;
  evidence?: string;
  price: string;
  quotedAt: string | null;
  date: string;
  kind: string;
  source: string;
  dataVersion: string | null;
};
export type RiskState =
  | "no_position"
  | "unconfigured"
  | "cleared"
  | "waiting_quote"
  | "observed"
  | "stop_loss"
  | "take_profit"
  | "failed";
export type RiskAlert = {
  id: string;
  revision: string;
  cycleId: string;
  sessionId: string | null;
  recordedAt: string;
  kind: string;
  threshold: string;
  quote: RiskQuote | null;
  quantity: number;
};
export type RiskLog = (RiskRule & { type: "rule" }) | (RiskAlert & { type: "alert" });
export type RiskData = {
  mode: AccountMode;
  symbol: string;
  strategy: string;
  asOf: string;
  knownAt: string;
  cycleId: string | null;
  sessionId: string | null;
  quantity: number;
  positionVerified: boolean;
  revision: string | null;
  rule: RiskRule | null;
  state: RiskState;
  stateReason?: string | null;
  lastEvaluation: null | {
    id: string;
    revision: string;
    cycleId: string;
    state: RiskState;
    checkedAt: string;
    quantity: number;
    quote: RiskQuote | null;
    reason: string | null;
    alertId: string | null;
  };
  history: RiskLog[];
  nextOffset: number | null;
};
export const riskStateLabels: Record<RiskState, string> = {
  no_position: "该策略无持仓",
  unconfigured: "尚未设置",
  cleared: "已清除",
  waiting_quote: "等待有效行情",
  observed: "已核对，未触发",
  stop_loss: "触发止损",
  take_profit: "触发止盈",
  failed: "评估失败",
};
export const accountName = (mode: AccountMode) => (mode === "offline" ? "离线演练账户" : "正式账户");
export function allowedBack(value: string | null) {
  if (!value?.startsWith("#")) return "";
  const params = new URLSearchParams(value.slice(1));
  return ["portfolio", "monitor", "sessions"].includes(params.get("view") ?? "") &&
    params.get("panel") !== "risk"
    ? value
    : "";
}
export type RiskSection = "disclosures" | "announcements";
export function riskHref(scope: RiskScope, back?: string, section?: RiskSection) {
  const p = new URLSearchParams({ view: "portfolio", panel: "risk", mode: scope.mode, symbol: scope.symbol });
  if (section) p.set("section", section);
  if (scope.strategy) p.set("strategy", scope.strategy);
  if (scope.cutoff) {
    p.set("asOf", scope.cutoff.asOf);
    p.set("knownAt", scope.cutoff.knownAt);
  }
  if (allowedBack(back ?? null)) p.set("back", back!);
  return "#" + p;
}
export function riskPath(
  scope: RiskScope,
  offset = 0,
  resource: "risk" | "exit-condition" | "exit-condition/sources" | RiskSection = "risk",
) {
  const q = new URLSearchParams({ mode: scope.mode, symbol: scope.symbol, strategy: scope.strategy });
  if (scope.cutoff) {
    q.set("asOf", scope.cutoff.asOf);
    q.set("knownAt", scope.cutoff.knownAt);
  }
  q.set("limit", "20");
  if (offset) q.set("offset", String(offset));
  return "/api/research/portfolio/" + resource + "?" + q;
}
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
});
export function riskMoment(value: string | null | undefined) {
  return value && Number.isFinite(Date.parse(value))
    ? clock.format(new Date(value)) + "（上海）"
    : "时间未记录";
}
export function inRiskScope(
  data: Pick<RiskData, "mode" | "symbol" | "strategy" | "asOf" | "knownAt">,
  scope: RiskScope,
) {
  if (data.mode !== scope.mode || data.symbol !== scope.symbol || data.strategy !== scope.strategy)
    return false;
  return (
    !scope.cutoff ||
    (data.asOf === scope.cutoff.asOf &&
      Date.parse(data.knownAt) ===
        Math.min(Date.parse(scope.cutoff.knownAt), Date.parse(scope.cutoff.asOf + "T23:59:59.999+08:00")))
  );
}
export function parseRisk(p: URLSearchParams): RiskScope | null {
  const mode = p.get("mode"),
    symbol = p.get("symbol") ?? "",
    strategy = p.get("strategy") ?? "";
  if ((mode !== "tushare" && mode !== "offline") || !/^\d{6}\.(SH|SZ|BJ)$/.test(symbol)) return null;
  if (p.has("asOf") || p.has("knownAt")) {
    const day = p.get("asOf") ?? "",
      at = p.get("knownAt") ?? "";
    if (!isCalendarDate(day) || !/(Z|[+-]\d\d:\d\d)$/.test(at) || !Number.isFinite(Date.parse(at)))
      return null;
    return { mode, symbol, strategy, cutoff: { asOf: day, knownAt: at } };
  }
  return { mode, symbol, strategy };
}
export function priceText(value: string | number | null | undefined) {
  return value == null ? "未设置" : String(value) + " 元";
}
export type RiskDraft = { stopLoss: string; takeProfit: string; reason: string; expectedRevision: string };
function priceUnits(price: string) {
  const [integer, fraction = ""] = price.split(".");
  return BigInt(integer + fraction.padEnd(4, "0"));
}
export function riskChange(d: RiskDraft) {
  const stopLoss = d.stopLoss.trim() || null,
    takeProfit = d.takeProfit.trim() || null,
    reason = d.reason.trim();
  for (const price of [stopLoss, takeProfit]) {
    if (price && (!/^\d{1,12}(?:\.\d{1,4})?$/.test(price) || priceUnits(price) === 0n))
      throw new Error("人民币价格须大于 0，整数最多十二位，小数最多四位。");
  }
  if (stopLoss && takeProfit && priceUnits(stopLoss) >= priceUnits(takeProfit))
    throw new Error("止损价须低于止盈价。");
  if (!reason || reason.length > 1000) throw new Error("请填写 1 至 1,000 字的变更原因。");
  return { stopLoss, takeProfit, expectedRevision: d.expectedRevision, reason };
}

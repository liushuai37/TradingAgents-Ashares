import { isCalendarDate } from "../../src/contracts/dates";

const filterNames = [
  "symbol",
  "sessionId",
  "runId",
  "from",
  "to",
  "mode",
  "frameworkId",
  "ruleVersion",
  "materialId",
  "materialVersion",
  "signalKind",
  "outcome",
  "minReturnPct",
  "maxReturnPct",
  "knownAt",
] as const;
export type HistoryField = (typeof filterNames)[number];
export type RunFilters = Partial<Record<HistoryField, string>>;
export type SearchLocation = {
  filters: RunFilters;
  offset: number;
  limit: number;
  anchor: string;
  picks: string[];
};
export const initialSearch: SearchLocation = { filters: {}, offset: 0, limit: 20, anchor: "", picks: [] };
export const signalKinds: Record<string, string> = {
  B1: "一类买点",
  B2: "二类买点",
  B3: "三类买点",
  S1: "一类卖点",
  S2: "二类卖点",
  S3: "三类卖点",
  turtleEntry: "海龟 · 通道突破",
  turtleAdd: "海龟 · 加仓",
  turtleExit: "海龟 · 退出",
  dragonListing: "龙虎榜 · 上榜披露",
  sectorTopEntry: "板块轮动 · 进入前五",
  sectorTopExit: "板块轮动 · 离开前五",
};
export const tradeOutcomes: Record<string, string> = {
  profit: "盈利",
  loss: "亏损",
  flat: "持平",
  abstained: "放弃交易",
};

function cleanFilters(filters: RunFilters) {
  const result: RunFilters = {};
  for (const key of filterNames) {
    const value = filters[key]?.trim();
    if (value) result[key] = key === "symbol" ? value.toUpperCase() : value;
  }
  return result;
}

export function parseSearch(hash: string): SearchLocation {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const offset = Number(params.get("offset"));
  const limit = Number(params.get("limit") || initialSearch.limit);
  return {
    filters: cleanFilters(Object.fromEntries(params)),
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
    limit: Number.isSafeInteger(limit) && limit >= 1 && limit <= 50 ? limit : initialSearch.limit,
    anchor: params.get("anchor") || "",
    picks: [...new Set([params.get("left"), params.get("right")].filter((s): s is string => Boolean(s)))],
  };
}

export function runSearchHref(
  route: Partial<SearchLocation> = {},
  panel: "search" | "comparison" = "search",
) {
  const params = new URLSearchParams({ view: "sessions", panel });
  for (const [name, value] of Object.entries(cleanFilters(route.filters ?? {}))) params.set(name, value);
  if (route.offset) params.set("offset", String(route.offset));
  if (route.limit && route.limit !== initialSearch.limit) params.set("limit", String(route.limit));
  if (route.anchor) params.set("anchor", route.anchor);
  const [left, right] = route.picks ?? [];
  if (left) params.set("left", left);
  if (right && right !== left) params.set("right", right);
  return "#" + params;
}

export function selectRun(picks: string[], runId: string) {
  if (picks.includes(runId)) return picks.filter((id) => id !== runId);
  return picks.length < 2 ? [...picks, runId] : picks;
}

export function searchProblem(filters: RunFilters) {
  if ((filters.from && !isCalendarDate(filters.from)) || (filters.to && !isCalendarDate(filters.to)))
    return "请选择有效的研究日期。";
  if (filters.from && filters.to && filters.from > filters.to) return "研究开始日期不能晚于结束日期。";
  const { minReturnPct: min, maxReturnPct: max } = filters;
  if ([min, max].some((value) => value && !Number.isFinite(Number(value)))) return "实际收益率须为有限数值。";
  if (min && max && Number(min) > Number(max)) return "最低实际收益率不能大于最高实际收益率。";
  if (filters.materialVersion && !/^[a-f0-9]{64}$/.test(filters.materialVersion))
    return "资料版本须为完整的 64 位小写 SHA-256。";
  if (
    filters.knownAt &&
    (!/(Z|[+-]\d{2}:\d{2})$/i.test(filters.knownAt) || !Number.isFinite(Date.parse(filters.knownAt)))
  )
    return "知识截止时刻须包含时区，例如 2026-12-02T15:00:00+08:00。";
  return "";
}

export function searchBody(route: SearchLocation) {
  const { minReturnPct, maxReturnPct, knownAt, ...criteria } = cleanFilters(route.filters);
  return {
    ...criteria,
    ...(minReturnPct ? { minReturnPct: Number(minReturnPct) } : {}),
    ...(maxReturnPct ? { maxReturnPct: Number(maxReturnPct) } : {}),
    ...(knownAt || route.anchor ? { knownAt: knownAt || route.anchor } : {}),
    offset: route.offset,
    limit: route.limit,
  };
}

export type HistoryRun = {
  runId: string;
  sessionId: string;
  runNumber: number;
  date: string;
  symbol: string;
  mode: "offline" | "tushare";
  question: string;
  createdAt: string | null;
  firstKnownAt?: string | null;
  reportKnownAt?: string | null;
  reportTimeBasis?: string | null;
  reportAvailable: boolean;
  reportHref: string | null;
  evidenceHref: string;
  frameworks: {
    instanceId: string;
    frameworkId: string;
    ruleVersion: string;
    dataVersion: string;
    observationId: string;
    asOf: string;
  }[];
  methods: { methodId: string; ruleVersion: string; evidence: string }[];
  materials: { id: string; version: string }[];
  signals: { kind: string; status: string; source: string; evidence: string }[];
  outcome: null | {
    reviewId: string;
    asOf: string;
    recordedAt: string;
    kind: string;
    returnPct: number | null;
  };
};
export type SearchResults = {
  knownAt: string;
  offset: number;
  limit: number;
  nextOffset: number | null;
  items: HistoryRun[];
};

export function reportTimeLabel(basis?: string | null) {
  if (basis === "baseline") return "迁移时已留存报告";
  if (basis === "terminal") return "原始运行完成事件";
  if (basis === "checkpoint") return "完成检查点";
  if (basis === "transition") return "成功状态记录";
  return "报告可核实时间";
}

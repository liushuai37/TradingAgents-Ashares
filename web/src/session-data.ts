import { isCalendarDate } from "../../src/contracts/dates";
import { parseHistory } from "./history-query";
import type { ResearchInput, TaskStatus } from "./task-data";

export const sessionsApi = "/api/research/sessions";
export function sessionSource(source: string) {
  return ({ MANUAL: "手动发起", AUTO_SIGNAL: "自动研究信号", TRADE_IMPORT: "成交补录",
    SIGNAL: "信号触发", SIGNAL_TRIGGER: "信号触发" } as Record<string, string>)[source] ?? source;
}
export type ResearchSession = {
  id: string;
  symbol: string | null;
  mode: ResearchInput["mode"] | null;
  source: string;
  status: string;
  createdAt: string | null;
  archivedAt?: string | null;
  runCount: number;
  lastRunId: string | null;
  lastRunStatus: TaskStatus | null;
};

type SessionRoute = {
  symbol?: string;
  session?: string;
  run?: string;
  page?: number;
  asOf?: string;
  knownAt?: string;
};
export function sessionHref({ symbol, session, run, page, asOf, knownAt }: SessionRoute = {}) {
  const params = new URLSearchParams({ view: "sessions" });
  if (symbol) params.set("symbol", symbol);
  if (session) params.set("session", session);
  if (session && run) params.set("run", run);
  if (session && asOf) params.set("asOf", asOf);
  if (session && asOf && knownAt) params.set("knownAt", knownAt);
  if (page && page > 1) params.set("page", String(page));
  return `#${params}`;
}

export function sessionRoute(hash: string) {
  const { symbol, page } = parseHistory(hash);
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  return {
    symbol,
    page,
    session: params.get("session") || "",
    run: params.get("run") || "",
    asOf: params.get("asOf") || "",
    knownAt: params.get("knownAt") || "",
  };
}

export function followupIntent(
  question: string,
  date: string,
  today: string,
  previous?: { key: string; body: string },
  inheritFrameworks = true,
) {
  const trimmed = question.trim();
  if (!trimmed || trimmed.length > 2000) throw new Error("请输入 1 至 2,000 字的研究问题。");
  if (!isCalendarDate(date) || date > today) throw new Error("请选择有效的研究日期，最晚可选上海当地今天。");
  const body = JSON.stringify({
    question: trimmed,
    date,
    ...(inheritFrameworks ? {} : { frameworkInstanceIds: [] }),
  });
  return previous?.body === body ? previous : { key: crypto.randomUUID(), body };
}

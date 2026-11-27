import type { Source } from "../../src/contracts/citations";
import type { EventEnvelope } from "../../src/contracts/events";

export type ResearchInput = { symbol: string; date: string; question: string; mode: "offline" | "tushare" };
export type Task = {
  id: string;
  input: ResearchInput;
  status: "running" | "succeeded" | "failed";
  error?: string | null;
  createdAt?: string | null;
};
export type TaskView = "overview" | "studio" | "flow" | "report";
export function taskView(view: string | null): TaskView {
  return view === "studio" || view === "flow" || view === "report" ? view : "overview";
}
export const statusText = { running: "研究中", succeeded: "已完成", failed: "失败" } as const;
export const api = "/api/research/tasks";
export const sample: ResearchInput = {
  symbol: "600519.SH",
  date: "2026-11-20",
  question: "请分析近期日线价格走势，列出数据依据和研究局限。",
  mode: "offline",
};
export const modeText = (mode: ResearchInput["mode"]) =>
  mode === "offline" ? "离线合成样本" : "Tushare Pro";

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = Array.isArray(body.detail)
      ? body.detail.map((e: { msg: string }) => e.msg).join("，")
      : body.detail;
    throw new Error(typeof detail === "string" ? detail : `请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export function overviewFacts(events: readonly EventEnvelope[]) {
  const runs = new Set<string>();
  const calls = new Set<number>();
  const evidence = new Set<string>();
  let sources: Source[] = [];
  let durationMs: number | undefined;
  for (const { event, run, seq } of events) {
    if (event.type === "agent.started" && run) runs.add(run);
    if (event.type === "tool.called") calls.add(seq);
    if (event.type === "tool.completed" && event.evidence) evidence.add(event.evidence);
    if (event.type === "turn.completed") {
      sources = event.sources ?? [];
      durationMs = event.durationMs;
    }
  }
  return { agents: runs.size, tools: calls.size, evidence: evidence.size, sources, durationMs };
}

export function taskHref(id: string, view: TaskView = "overview") {
  return `#${new URLSearchParams({ task: id, view }).toString()}`;
}

export function workspacePage(view: string | null, emptyDesk: boolean) {
  if (view === "data" || view === "history" || view === "new") return view;
  return emptyDesk ? "new" : "task";
}

export function datasetHref(query: {
  dataset: string;
  symbol?: string;
  asOf?: string;
  from?: string;
  limit?: number;
}) {
  const params = new URLSearchParams({ view: "data", dataset: query.dataset });
  for (const key of ["symbol", "asOf", "from", "limit"] as const) {
    const value = query[key];
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  return `#${params}`;
}

import type { Source } from "../../src/contracts/citations";
import type { EventEnvelope } from "../../src/contracts/events";
import type { Depth, ResearchConfigSnapshot } from "./research-config";

export type ResearchInput = {
  symbol: string;
  date: string;
  question: string;
  mode: "offline" | "tushare";
  modelProfile?: string;
  comparisonId?: string;
  marketId?: string;
  cockpitSnapshotId?: string;
  workflowId?: string;
  frameworkInstanceIds?: string[];
  depth?: Depth;
};
export const statusText = {
  queued: "排队中",
  running: "研究中",
  cancelling: "正在停止",
  cancelled: "已取消",
  succeeded: "已完成",
  failed: "失败",
} as const;
export type TaskStatus = keyof typeof statusText;
export type Task = {
  id: string;
  sessionId?: string | null;
  runNumber?: number | null;
  input: ResearchInput & { automaticEventId?: string };
  status: TaskStatus;
  retryOf?: string | null;
  rootId?: string | null;
  retryIds?: string[];
  config?: ResearchConfigSnapshot | null;
  error?: string | null;
  createdAt?: string | null;
};
export type TaskView = "overview" | "studio" | "flow" | "report";
export function taskView(view: string | null): TaskView {
  return view === "studio" || view === "flow" || view === "report" ? view : "overview";
}
export function activeTask(status: TaskStatus) {
  return status === "queued" || status === "running" || status === "cancelling";
}
const statusOrder: Record<TaskStatus, number> = {
  queued: 0,
  running: 1,
  cancelling: 2,
  cancelled: 3,
  succeeded: 3,
  failed: 3,
};
/** Status events and the response to a stop request may arrive in either order. */
export function advanceTask(task: Task, patch: Partial<Task> & { status: TaskStatus }): Task {
  if (
    task.status !== patch.status &&
    (!activeTask(task.status) || statusOrder[patch.status] < statusOrder[task.status])
  )
    return task;
  return { ...task, ...patch };
}
export const api = "/api/research/tasks";
export const sample: ResearchInput = {
  symbol: "600519.SH",
  date: "2026-11-20",
  question: "请分析近期日线价格走势，列出数据依据和研究局限。",
  mode: "offline",
};
export const modeText = (mode: ResearchInput["mode"]) =>
  mode === "offline" ? "离线合成样本" : "Tushare Pro";

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = Array.isArray(body.detail)
      ? body.detail.map((e: { msg: string }) => e.msg).join("，")
      : body.detail;
    throw new HttpError(response.status, typeof detail === "string" ? detail : `请求失败（HTTP ${response.status}）`);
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
  if (view === "sessions") return view;
  if (view === "monitor" || view === "service-metrics" || view === "frameworks") return view;
  if (view === "replay" || view === "portfolio" || view === "logs") return view;
  if (view === "workflows" || view === "breadth" || view === "rotation") return view;
  if (view === "comparison" || view === "data" || view === "history" || view === "new" || view === "settings")
    return view;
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

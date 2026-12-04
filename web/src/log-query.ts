export const levelLabels = {
  DEBUG: "调试",
  INFO: "信息",
  WARNING: "警告",
  ERROR: "错误",
  CRITICAL: "严重",
} as const;
export const sourceLabels = {
  api: "Web API",
  worker: "研究执行器",
  service: "服务进程",
  engine: "研究引擎",
} as const;
export const kindLabels = { output: "服务输出", request: "请求记录", all: "全部日志" } as const;
const rangeHours = { hour: 1, day: 24, week: 168 };

export type RuntimeLog = {
  id: number;
  timestamp: string;
  level: keyof typeof levelLabels;
  source: keyof typeof sourceLabels;
  message: string;
  logger?: string;
  traceback?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  taskId?: string;
};

export type LogFilters = {
  kind: keyof typeof kindLabels;
  range: keyof typeof rangeHours | "custom";
  start: string;
  end: string;
  level: RuntimeLog["level"] | "";
  source: RuntimeLog["source"] | "";
  query: string;
};
export const defaultLogFilters: LogFilters = {
  kind: "output",
  range: "day",
  start: "",
  end: "",
  level: "",
  source: "",
  query: "",
};

export function logWindow(filters: LogFilters, now = Date.now()) {
  const { range } = filters;
  const custom = range === "custom";
  const until = custom ? Date.parse(`${filters.end}+08:00`) : now;
  const since = custom ? Date.parse(`${filters.start}+08:00`) : until - rangeHours[range] * 3_600_000;
  if (!(since < until)) throw new Error("结束时间须晚于开始时间。");
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString() };
}

export function logRequest(filters: LogFilters, bounds: ReturnType<typeof logWindow>, before?: number) {
  const params = new URLSearchParams({ ...bounds, limit: "50", kind: filters.kind });
  for (const key of ["level", "source", "query"] as const) {
    const value = filters[key].trim();
    if (value) params.set(key, value);
  }
  if (before !== undefined) params.set("before", String(before));
  return `/api/system/logs?${params}`;
}

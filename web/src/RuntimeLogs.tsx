import { AuditOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import { type FormEvent, useEffect, useState } from "react";
import {
  defaultLogFilters,
  kindLabels,
  type LogFilters,
  levelLabels,
  logRequest,
  logWindow,
  type RuntimeLog,
  sourceLabels,
} from "./log-query";
import { request, taskHref } from "./task-data";
import "./runtime-logs.css";

const shanghai = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});
type LogPage = { logs: RuntimeLog[]; nextCursor: number | null };
function firstPage(filters: LogFilters) {
  return { filters, bounds: logWindow(filters), cursors: [] as number[] };
}
type LogQuery = ReturnType<typeof firstPage>;

function LogFiltersForm({ onApply }: { onApply: (filters: LogFilters) => void }) {
  const [draft, setDraft] = useState(defaultLogFilters);
  const [error, setError] = useState("");
  function change<K extends keyof LogFilters>(key: K, value: LogFilters[K]) {
    setDraft({ ...draft, [key]: value });
    setError("");
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    try {
      onApply(draft);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "请检查时间范围。");
    }
  }
  return (
    <form className="paper history-filter logs-filters" onSubmit={submit}>
      <div className="history-filter-field">
        <label htmlFor="log-kind">日志类型</label>
        <select
          id="log-kind"
          value={draft.kind}
          onChange={(e) => change("kind", e.target.value as LogFilters["kind"])}
        >
          {Object.entries(kindLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="history-filter-field">
        <label htmlFor="log-range">时间范围</label>
        <select
          id="log-range"
          value={draft.range}
          onChange={(e) => change("range", e.target.value as LogFilters["range"])}
        >
          <option value="hour">最近 1 小时</option>
          <option value="day">最近 24 小时</option>
          <option value="week">最近 7 天</option>
          <option value="custom">自定义时间</option>
        </select>
      </div>
      {draft.range === "custom" && (
        <>
          <div className="history-filter-field">
            <label htmlFor="log-start">开始时间（上海）</label>
            <input
              id="log-start"
              type="datetime-local"
              required
              value={draft.start}
              onChange={(e) => change("start", e.target.value)}
            />
          </div>
          <div className="history-filter-field">
            <label htmlFor="log-end">结束时间（上海）</label>
            <input
              id="log-end"
              type="datetime-local"
              required
              min={draft.start}
              value={draft.end}
              onChange={(e) => change("end", e.target.value)}
            />
          </div>
        </>
      )}
      <div className="history-filter-field">
        <label htmlFor="log-level">级别</label>
        <select
          id="log-level"
          value={draft.level}
          onChange={(e) => change("level", e.target.value as LogFilters["level"])}
        >
          <option value="">全部级别</option>
          {Object.entries(levelLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label} · {value}
            </option>
          ))}
        </select>
      </div>
      <div className="history-filter-field">
        <label htmlFor="log-source">来源</label>
        <select
          id="log-source"
          value={draft.source}
          onChange={(e) => change("source", e.target.value as LogFilters["source"])}
        >
          <option value="">全部来源</option>
          {Object.entries(sourceLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="history-filter-field log-keyword">
        <label htmlFor="log-query">关键词</label>
        <input
          id="log-query"
          type="search"
          maxLength={160}
          value={draft.query}
          placeholder={draft.kind === "request" ? "消息、路由或任务 ID" : "消息、记录器、堆栈或任务 ID"}
          onChange={(e) => change("query", e.target.value)}
        />
      </div>
      <button className="primary" type="submit">
        <SearchOutlined aria-hidden="true" />
        查询日志
      </button>
      {error && (
        <p className="error-note log-validation" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function RuntimeLogTable({ logs }: { logs: RuntimeLog[] }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can scroll this named table region.
    <section className="log-scroll" aria-labelledby="log-table-title" tabIndex={0}>
      <table aria-labelledby="log-table-title" className="log-table">
        <thead>
          <tr>
            {["时间（上海）", "级别", "来源", "日志详情"].map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {logs.map((log) => (
            <tr key={log.id}>
              <th scope="row">
                <time dateTime={log.timestamp}>{shanghai.format(new Date(log.timestamp))}</time>
              </th>
              <td data-label="级别">
                <span className={`log-level log-${log.level.toLowerCase()}`}>{log.level}</span>
              </td>
              <td data-label="来源">{sourceLabels[log.source]}</td>
              <td data-label="日志详情">
                {log.logger && <code className="log-logger">{log.logger}</code>}
                <pre className="log-message">{log.message}</pre>
                {log.traceback && (
                  <details className="log-traceback">
                    <summary>异常堆栈</summary>
                    <pre>{log.traceback}</pre>
                  </details>
                )}
                {log.source === "api" && !log.logger && (
                  <div className="log-http">
                    {log.method && <code>{log.method}</code>}
                    {log.route && <code>{log.route}</code>}
                    {log.status != null && <span>HTTP {log.status}</span>}
                    {log.durationMs != null && <span>{log.durationMs} ms</span>}
                  </div>
                )}
                {log.taskId && (
                  <a className="log-task" href={taskHref(log.taskId, "flow")}>
                    研究流程 · {log.taskId}
                  </a>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function useLogPage(lookup: LogQuery) {
  const [result, setResult] = useState<{ lookup: LogQuery; page?: LogPage; error?: string }>();
  useEffect(() => {
    const abort = new AbortController();
    const path = logRequest(lookup.filters, lookup.bounds, lookup.cursors.at(-1));
    request<LogPage>(path, { signal: abort.signal, cache: "no-store" })
      .then((page) => {
        if (!abort.signal.aborted) setResult({ lookup, page });
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted) setResult({ lookup, error: e instanceof Error ? e.message : "请求失败" });
      });
    return () => abort.abort();
  }, [lookup]);
  return result?.lookup === lookup ? result : undefined;
}

function LogPagination({
  lookup,
  setLookup,
  cursor,
}: {
  lookup: LogQuery;
  setLookup: (value: LogQuery) => void;
  cursor?: number | null;
}) {
  if (!lookup.cursors.length && cursor == null) return null;
  return (
    <nav className="history-pages log-pages" aria-label="运行日志分页">
      <button
        className="plain-button"
        type="button"
        disabled={!lookup.cursors.length}
        onClick={() => setLookup({ ...lookup, cursors: lookup.cursors.slice(0, -1) })}
      >
        上一页
      </button>
      <button
        className="plain-button"
        type="button"
        disabled={cursor == null}
        onClick={() => {
          if (cursor != null) setLookup({ ...lookup, cursors: [...lookup.cursors, cursor] });
        }}
      >
        下一页
      </button>
    </nav>
  );
}

export default function RuntimeLogs() {
  const [lookup, setLookup] = useState(() => firstPage(defaultLogFilters));
  const current = useLogPage(lookup);
  const page = current?.page;
  return (
    <>
      <header className="page-title logs-title">
        <span className="tile-icon">
          <AuditOutlined aria-hidden="true" />
        </span>
        <h1>运行日志</h1>
        <button type="button" className="plain-button" onClick={() => setLookup(firstPage(lookup.filters))}>
          <ReloadOutlined aria-hidden="true" />
          刷新
        </button>
      </header>
      <LogFiltersForm onApply={(filters) => setLookup(firstPage(filters))} />
      <section className="paper log-results">
        <div className="log-results-title">
          <h2 id="log-table-title">{kindLabels[lookup.filters.kind]}</h2>
          {page && (
            <span role="status">
              第 {lookup.cursors.length + 1} 页 · 本页 {page.logs.length} 条
            </span>
          )}
        </div>
        {!current && (
          <p role="status" className="loading-note">
            正在读取运行日志…
          </p>
        )}
        {current?.error && (
          <p role="alert" className="error-note">
            日志读取失败 · {current.error}{" "}
            <button type="button" onClick={() => setLookup({ ...lookup })}>
              重试
            </button>
          </p>
        )}
        {page &&
          (page.logs.length ? (
            <RuntimeLogTable logs={page.logs} />
          ) : (
            <p className="blank-state" role="status">
              此时间范围内没有符合条件的日志。可调整时间或筛选条件后重新查询。
            </p>
          ))}
        <LogPagination lookup={lookup} setLookup={setLookup} cursor={page?.nextCursor} />
      </section>
    </>
  );
}

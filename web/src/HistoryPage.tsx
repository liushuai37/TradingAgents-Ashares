import { FolderOpenOutlined, HistoryOutlined, RightOutlined, SearchOutlined } from "@ant-design/icons";
import { type FormEvent, useEffect, useState } from "react";
import {
  type HistoryFilters,
  historyLocation,
  historyRequest,
  pageSize,
  parseHistory,
  symbolPattern,
} from "./history-query";
import { activeTask, modeText, request, statusText, type Task, taskHref } from "./task-data";

const localTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function HistoryRow({ task }: { task: Task }) {
  return (
    <a href={taskHref(task.id)}>
      <span className="tile-icon">
        <FolderOpenOutlined />
      </span>
      <span className="history-name">
        <strong>{task.input.symbol}</strong>
        <span>{task.input.question}</span>
      </span>
      <span className="history-meta">
        {modeText(task.input.mode)}
        <small>截至 {task.input.date}</small>
      </span>
      {task.createdAt && (
        <time dateTime={task.createdAt} className="history-created" title="上海时间">
          发起 {localTime.format(new Date(task.createdAt))}
        </time>
      )}
      <span className={`state state-${task.status}`}>
        <span />
        {statusText[task.status]}
      </span>
      <RightOutlined />
    </a>
  );
}

export function HistoryPage({ hash, recent }: { hash: string; recent: Task[] }) {
  const filters = parseHistory(hash);
  const [symbol, setSymbol] = useState(filters.symbol);
  const [status, setStatus] = useState<HistoryFilters["status"]>(filters.status);
  const [items, setItems] = useState<Task[]>();
  const [error, setError] = useState("");
  const [version, refresh] = useState(0);
  const path = historyRequest(filters);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const result = await request<{ tasks: Task[] }>(path, {
          signal: controller.signal,
          cache: version ? "reload" : "no-store",
        });
        if (controller.signal.aborted) return;
        setItems(result.tasks);
        setError("");
        if (result.tasks.some((row) => activeTask(row.status))) timer = window.setTimeout(load, 3000);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "记录读取失败。");
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [path, version]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const next = historyLocation({ symbol: symbol.trim().toUpperCase(), status, page: 1 });
    if (next === hash) refresh((v) => v + 1);
    else window.location.hash = next;
  }
  const suggestions = [...new Set(recent.map((row) => row.input.symbol))];
  return (
    <>
      <header className="page-title">
        <span className="tile-icon">
          <HistoryOutlined />
        </span>
        <h1>研究记录</h1>
      </header>
      <form className="paper history-filter" onSubmit={submit}>
        <div className="history-filter-field">
          <label htmlFor="history-symbol">股票代码或 A 股市场</label>
          <input
            id="history-symbol"
            type="search"
            autoComplete="off"
            list="recent-research-symbols"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.trim().toUpperCase())}
            pattern={symbolPattern}
            placeholder="例如 600519 或 600519.SH"
            title="输入六位代码或完整股票代码"
          />
          <datalist id="recent-research-symbols">
            {suggestions.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </div>
        <div className="history-filter-field">
          <label htmlFor="history-status">任务状态</label>
          <select
            id="history-status"
            value={status}
            onChange={(e) => setStatus(e.target.value as HistoryFilters["status"])}
          >
            <option value="">全部状态</option>
            {Object.entries(statusText).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="primary">
          <SearchOutlined />
          筛选记录
        </button>
        {(status || symbol || filters.status || filters.symbol) && (
          <button
            type="button"
            className="plain-button"
            onClick={() => {
              setSymbol("");
              setStatus("");
              window.location.hash = historyLocation({ symbol: "", status: "", page: 1 });
            }}
          >
            清除筛选
          </button>
        )}
      </form>
      {error && (
        <p role="alert" className="error-note">
          记录读取失败 · {error}{" "}
          <button type="button" onClick={() => refresh((v) => v + 1)}>
            重试
          </button>
        </p>
      )}
      {!items && !error && (
        <p role="status" className="loading-note">
          正在读取研究记录…
        </p>
      )}
      {items && (
        <div className="paper history-list">
          {items.slice(0, pageSize).map((task) => (
            <HistoryRow key={task.id} task={task} />
          ))}
          {!items.length && (
            <p role="status" className="blank-state">
              {filters.symbol || filters.status ? "没有符合条件的研究记录。" : "当前页没有研究记录。"}
            </p>
          )}
        </div>
      )}
      {(filters.page > 1 || (items?.length ?? 0) > pageSize) && (
        <nav className="history-pages" aria-label="历史记录分页">
          {filters.page > 1 && (
            <a className="plain-button" href={historyLocation({ ...filters, page: filters.page - 1 })}>
              上一页
            </a>
          )}
          <span>第 {filters.page} 页</span>
          {(items?.length ?? 0) > pageSize && (
            <a className="plain-button" href={historyLocation({ ...filters, page: filters.page + 1 })}>
              下一页
            </a>
          )}
        </nav>
      )}
    </>
  );
}

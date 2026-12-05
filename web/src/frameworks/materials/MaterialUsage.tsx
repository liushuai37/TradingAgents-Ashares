import { useState } from "react";
import { sessionHref } from "../../session-data";
import { statusText, taskHref, type TaskStatus } from "../../task-data";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";
import { materialPath, moment } from "./materials-data";

type Use = {
  sessionId: string;
  runId: string;
  symbol: string | null;
  mode: string | null;
  date: string | null;
  status: TaskStatus;
  createdAt: string | null;
};
type Page = { id: string; version: string; runs: Use[]; nextOffset: number | null; until: string };

export function VersionRuns({ page, id, version }: { page: Page; id: string; version: string }) {
  if (page.id !== id || page.version !== version) return <p role="alert">研究记录与选择的资料版本不符。</p>;
  if (!page.runs.length) return <p>该页没有使用此版本的研究记录。</p>;
  return (
    <ul>
      {page.runs.map((run) => (
        <li key={run.runId}>
          <strong>{run.symbol ?? "标的未记录"}</strong> · {run.date ?? "研究日未记录"} ·{" "}
          {statusText[run.status] ?? run.status}
          <small>
            {run.mode === "offline" ? "离线账户" : run.mode === "tushare" ? "正式账户" : "来源未记录"}
            {run.createdAt && " · " + moment(run.createdAt)} · 会话 {run.sessionId.slice(0, 8)}
          </small>
          <a href={sessionHref({ session: run.sessionId, run: run.runId })}>会话记录</a>
          {run.status === "succeeded" && (
            <>
              {" "}
              · <a href={taskHref(run.runId, "report")}>研究报告</a>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function MaterialUsage({ id, version }: { id: string; version: string }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ offset: 0, until: "" });
  const { offset, until } = position;
  const limit = 20;
  const query = new URLSearchParams({ version, offset: String(offset), limit: String(limit) });
  if (until) query.set("until", until);
  const reading = useMonitorSnapshot<Page>(open ? materialPath(id) + "/runs?" + query : null, false);
  const next = reading.data?.nextOffset;
  function move(to: number) {
    setPosition({ offset: to, until: reading.data?.until ?? until });
  }
  return (
    <details
      className="material-usage"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setPosition({ offset: 0, until: "" });
      }}
    >
      <summary>使用此版本的研究</summary>
      {open && (
        <>
          {reading.error && (
            <p role="alert">
              {reading.error} <button onClick={reading.refresh}>重新读取</button>
            </p>
          )}
          {!reading.error && !reading.data && <p role="status">正在查询使用记录…</p>}
          {reading.data && <VersionRuns page={reading.data} id={id} version={version} />}
          {(offset > 0 || next != null) && (
            <div className="material-actions">
              {offset > 0 && <button onClick={() => move(Math.max(0, offset - limit))}>上一页研究</button>}
              {next != null && <button onClick={() => move(next)}>下一页研究</button>}
            </div>
          )}
        </>
      )}
    </details>
  );
}

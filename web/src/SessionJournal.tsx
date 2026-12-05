import { useState } from "react";
import type { EventEnvelope } from "../../src/contracts/events";
import { RunFrameworkEvidence } from "./frameworks/RunFrameworkEvidence";
import { RunMaterialArchive } from "./frameworks/materials/RunMaterialArchive";
import { progressRow } from "./progress";
import { sessionHref, type sessionRoute, sessionsApi } from "./session-data";
import { statusText, type TaskStatus } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

type JournalPage = {
  question: string | null;
  runNumber: number;
  status: TaskStatus;
  events: EventEnvelope[];
  nextAfter: number | null;
};
const checkpointStates = { ready: "可用", failed: "保存失败", invalid: "校验失败", missing: "无检查点" };
type Checkpoint = {
  status: keyof typeof checkpointStates;
  formatVersion: number | null;
  createdAt: string | null;
  reason: string | null;
  checkpoint: unknown;
};

export function JournalEvents({ events }: { events: EventEnvelope[] }) {
  return (
    <ol className="session-events">
      {events.map((row) => {
        const item = progressRow(row);
        return (
          <li key={row.seq}>
            <details>
              <summary>
                #{row.seq} · {item?.title || row.event.type} <time dateTime={row.ts}>{row.ts}</time>
              </summary>
              {item?.detail && <p>{item.detail}</p>}
              {row.event.type === "turn.completed" && <p className="session-answer">{row.event.answer}</p>}
              <details>
                <summary>事件原文</summary>
                <pre>{JSON.stringify(row, null, 2)}</pre>
              </details>
            </details>
          </li>
        );
      })}
    </ol>
  );
}

export function SessionJournal({ route }: { route: ReturnType<typeof sessionRoute> }) {
  const [cursors, setCursors] = useState([-1]);
  const path = `${sessionsApi}/${encodeURIComponent(route.session)}/runs/${encodeURIComponent(route.run)}`;
  const journal = useMonitorSnapshot<JournalPage>(`${path}/journal?after=${cursors.at(-1)}&limit=50`, true);
  const saved = useMonitorSnapshot<Checkpoint>(`${path}/checkpoint`, true);
  const page = journal.data;
  const next = page?.nextAfter;
  return (
    <>
      <a className="text-action" href={sessionHref({ ...route, run: "" })}>
        返回所属会话
      </a>
      <section className="paper session-runs">
        <h2>{page ? `第 ${page.runNumber} 轮 · ` : ""}对话与原始记录</h2>
        {journal.error && (
          <p role="alert" className="error-note">
            {journal.error}{" "}
            <button type="button" onClick={journal.refresh}>
              重试
            </button>
          </p>
        )}
        {!page && !journal.error && <p role="status">正在读取原始记录…</p>}
        {page && (
          <>
            <p>
              {page.question || "原问题未记录"} · {statusText[page.status]}
            </p>
            {page.events.length > 0 ? <JournalEvents events={page.events} /> : <p>本页暂无运行事件。</p>}
            <nav className="history-pages" aria-label="原始记录分页">
              {cursors.length > 1 && (
                <button
                  className="plain-button"
                  type="button"
                  onClick={() => setCursors((c) => c.slice(0, -1))}
                >
                  上一页记录
                </button>
              )}
              {next != null && (
                <button
                  className="plain-button"
                  type="button"
                  onClick={() => setCursors((c) => [...c, next])}
                >
                  下一页记录
                </button>
              )}
              <button
                className="plain-button"
                type="button"
                onClick={() => {
                  journal.refresh();
                  saved.refresh();
                }}
              >
                刷新记录
              </button>
            </nav>
          </>
        )}
      </section>
      <RunFrameworkEvidence key={route.session + route.run} sessionId={route.session} runId={route.run} />
      <RunMaterialArchive sid={route.session} rid={route.run} />
      {saved.error && (
        <p role="alert" className="error-note">
          恢复检查点读取失败 · {saved.error}{" "}
          <button type="button" onClick={saved.refresh}>
            重试
          </button>
        </p>
      )}
      {saved.data && (
        <section className="paper session-runs">
          <h2>恢复检查点 · {checkpointStates[saved.data.status]}</h2>
          {saved.data.reason && <p>{saved.data.reason}</p>}
          {saved.data.status === "ready" && (
            <details>
              <summary>查看保存的上下文（格式 {saved.data.formatVersion}）</summary>
              <pre>{JSON.stringify(saved.data.checkpoint, null, 2)}</pre>
            </details>
          )}
        </section>
      )}
    </>
  );
}

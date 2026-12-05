import { useState } from "react";
import { sessionHref, type ResearchSession } from "../session-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { type Cycle, type Review, actionText, cycleApi, cycleHref, issues, recordedDate } from "./cycle-data";
import { CycleMetrics, CycleEvidence } from "./CycleEvidence";
import { CycleForms } from "./CycleForms";
import { CycleProposals } from "./CycleProposals";
import { Improvements } from "./Improvements";
import { taskHref } from "../task-data";
import "./cycle.css";

const states = { open: "待复核", reviewed: "已复核，待关闭", closed: "已关闭留档" };
export function RecordedReview({ review: r }: { review: Review }) {
  return (
    <details className="cycle-saved">
      <summary>
        {r.asOf} · {r.path === "traded" ? "交易复盘" : "未交易验证"} · {r.summary}
      </summary>
      <p>
        记录时间 {recordedDate(r.recordedAt)} · 决策编号 {r.decisionId}
      </p>
      <p>{r.summary}</p>
      {r.reviewedChange && (
        <p>
          新增报告已由人工复核 · {r.reviewedChange.operatorNote}{" "}
          <a href={taskHref(r.reviewedChange.runId, "report")}>查看新增报告</a>
        </p>
      )}
      {r.followupRunId && (
        <a href={sessionHref({ session: r.sessionId, run: r.followupRunId })}>查看后续验证轮次及原始证据</a>
      )}
      <dl>
        {Object.entries(issues).map(([k, label]) => (
          <div key={k}>
            <dt>{label}</dt>
            <dd>{r.issues[k as keyof typeof issues]}</dd>
          </div>
        ))}
      </dl>
      {r.suggestions.length > 0 && (
        <Improvements sid={r.sessionId} reviewId={r.id} suggestions={r.suggestions} />
      )}
      <details>
        <summary>该次复盘留存的核算及证据</summary>
        <CycleMetrics metrics={r.metrics} />
        <CycleEvidence sid={r.sessionId} evidence={r.evidence} />
      </details>
    </details>
  );
}
function CycleBody({ sid, source, changed }: { sid: string; source: string; changed: () => void }) {
  const reading = useMonitorSnapshot<Cycle>(cycleApi(sid), false);
  const [message, setMessage] = useState("");
  const c = reading.data;
  const refresh = (message: string) => {
    setMessage(message);
    reading.refresh();
    changed();
  };
  return (
    <div className="cycle-body">
      {reading.error && (
        <p role="alert" className="error-note">
          {reading.error} <button onClick={reading.refresh}>重试读取复盘</button>
        </p>
      )}
      {!c && !reading.error && <p role="status">正在读取会话复盘…</p>}
      {message && <p role="status">{message}</p>}
      {c && c.sessionId === sid && (
        <>
          <div className="cycle-state">
            <strong>{states[c.state]}</strong>
            <button type="button" disabled={reading.loading} onClick={reading.refresh}>
              刷新复盘
            </button>
          </div>
          {c.closedAt ? (
            <p>
              关闭于 {recordedDate(c.closedAt)} · {c.closeReason}
            </p>
          ) : c.archivedAt ? (
            <p>研究会话已于 {recordedDate(c.archivedAt)} 归档，可在此补充决策与复盘。</p>
          ) : null}
          <section className="cycle-subsection">
            <h3>决策记录</h3>
            {c.decisions.length ? (
              <ol>
                {c.decisions.map((d) => (
                  <li key={d.id}>
                    <strong>{actionText(d.action)}</strong> · {d.reason}
                    <small>
                      {recordedDate(d.recordedAt)}{" "}
                      {d.runId && <a href={sessionHref({ session: sid, run: d.runId })}>查看决策依据</a>}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p>尚未记录交易或放弃交易的决定。</p>
            )}
          </section>
          <section className="cycle-subsection">
            <h3>{c.closedAt ? "留档交易结果" : "当前交易结果"}</h3>
            <CycleMetrics metrics={c.metrics} />
            <details>
              <summary>查看会话证据索引</summary>
              <CycleEvidence sid={sid} evidence={c.evidence} />
            </details>
          </section>
          <section className="cycle-subsection">
            <h3>历次复盘</h3>
            {c.reviews.length ? (
              c.reviews
                .slice()
                .reverse()
                .map((r) => <RecordedReview key={r.id} review={r} />)
            ) : (
              <p>尚无已保存的复盘。</p>
            )}
            {c.state === "open" && c.reviews.length > 0 && <p>会话已有新记录，关闭前需重新复核。</p>}
          </section>
          {c.state !== "closed" && (
            <CycleForms cycle={c} imported={source === "TRADE_IMPORT"} saved={refresh} />
          )}
          <CycleProposals
            sid={sid}
            closed={Boolean(c.archivedAt)}
            onChange={() => refresh("草稿处理结果已保存。")}
          />
        </>
      )}
      {c && c.sessionId !== sid && <p role="alert">返回的复盘与当前会话不符，请重新读取。</p>}
    </div>
  );
}
export function SessionCyclePanel({ session, changed }: { session: ResearchSession; changed: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="paper session-runs cycle-panel">
      <h2>会话复盘</h2>
      <div className="cycle-buttons">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起复盘" : "展开会话复盘"}
        </button>
        <a href={cycleHref(session.id)}>进入复盘详情</a>
      </div>
      {open && <CycleBody sid={session.id} source={session.source} changed={changed} />}
    </section>
  );
}
export function SessionCyclePage({ sid }: { sid: string }) {
  const session = useMonitorSnapshot<ResearchSession>(
    "/api/research/sessions/" + encodeURIComponent(sid),
    false,
  );
  return (
    <>
      <a className="text-action" href={sessionHref({ session: sid })}>
        返回所属会话
      </a>
      <section className="paper session-runs cycle-panel">
        <h2>{session.data?.symbol && session.data.symbol + " · "}会话复盘</h2>
        <small>会话编号 {sid}</small>
        {session.error && (
          <p role="alert">
            {session.error} <button onClick={session.refresh}>重新读取会话</button>
          </p>
        )}
        {session.data && <CycleBody sid={sid} source={session.data.source} changed={session.refresh} />}
      </section>
    </>
  );
}

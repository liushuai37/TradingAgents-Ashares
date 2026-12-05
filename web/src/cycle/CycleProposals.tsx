import { useState } from "react";
import { sessionHref } from "../session-data";
import { request, taskHref } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { actionText, cycleApi, issues, recordedDate, type Action, type Issues } from "./cycle-data";

type Proposal = {
  id: string;
  sessionId: string;
  runId: string;
  operation: "record_decision" | "record_review" | "close_research_cycle";
  payload: {
    runId?: string;
    action?: Action;
    reason?: string;
    summary?: string;
    asOf?: string;
    decisionId?: string;
    reviewId?: string;
    followupRunId?: string;
    issues?: Issues;
    suggestions?: string[];
  };
  requestedAt: string;
  expiresAt: string;
  status: string;
  runReview?: { runId: string; reportDigest: string; date: string } | null;
};
const operations = {
  record_decision: "记录决策",
  record_review: "保存复盘",
  close_research_cycle: "关闭并留档",
};
function Row({ p, closed, onChange }: { p: Proposal; closed: boolean; onChange: () => void }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const body = p.payload;
  const [checked, setChecked] = useState(false),
    [note, setNote] = useState("");
  const extra = p.operation === "close_research_cycle" ? p.runReview : null;
  async function decide(action: "confirm" | "reject") {
    setBusy(true);
    setError("");
    try {
      await request(cycleApi(p.sessionId) + "/proposals/" + encodeURIComponent(p.id) + "/" + action, {
        method: "POST",
        headers: { "X-Research-Decision": "user", "Content-Type": "application/json" },
        ...(extra && action === "confirm"
          ? {
              body: JSON.stringify({
                acknowledgedRunId: extra.runId,
                expectedReportDigest: extra.reportDigest,
                operatorNote: note.trim(),
              }),
            }
          : {}),
      });
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : "处理失败。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <li>
      <details>
        <summary>
          {operations[p.operation]} · {recordedDate(p.requestedAt)}
        </summary>
        <p>
          来源 <a href={sessionHref({ session: p.sessionId, run: p.runId })}>提议所在研究轮次</a> · 到期{" "}
          {recordedDate(p.expiresAt)}
        </p>
        {body.action && <p>决策 · {actionText(body.action)}</p>}
        {body.runId && (
          <p>
            <a href={sessionHref({ session: p.sessionId, run: body.runId })}>查看依据轮次</a>
          </p>
        )}
        {body.reason && <p>理由 · {body.reason}</p>}
        {body.asOf && <p>复核截止 {body.asOf}</p>}
        {body.decisionId && <p>关联决策 {body.decisionId}</p>}
        {body.reviewId && <p>关联复盘 {body.reviewId}</p>}
        {body.followupRunId && (
          <a href={sessionHref({ session: p.sessionId, run: body.followupRunId })}>查看后续验证</a>
        )}
        {body.summary && <p>结论 · {body.summary}</p>}
        {body.issues && (
          <dl>
            {Object.entries(issues).map(([k, label]) => (
              <div key={k}>
                <dt>{label}</dt>
                <dd>{body.issues?.[k as keyof Issues]}</dd>
              </div>
            ))}
          </dl>
        )}
        {body.suggestions?.length ? (
          <ul>
            {body.suggestions.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        ) : null}
        {extra && (
          <div className="cycle-form">
            <p>
              本次关闭草稿新增了一份报告。{" "}
              <a href={taskHref(extra.runId, "report")}>{extra.date} · 查看新增报告</a>
            </p>
            <label className="cycle-check">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              我已复核这份新增报告。
            </label>
            <label>
              新增报告人工复核说明
              <textarea rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        <div className="cycle-buttons">
          <button
            disabled={
              busy ||
              closed ||
              (p.operation === "close_research_cycle" && (!extra || !checked || !note.trim()))
            }
            onClick={() => void decide("confirm")}
          >
            确认{operations[p.operation]}
          </button>
          <button disabled={busy} onClick={() => void decide("reject")}>
            拒绝此草稿
          </button>
        </div>
      </details>
    </li>
  );
}
export function CycleProposals({
  sid,
  closed,
  onChange,
}: {
  sid: string;
  closed: boolean;
  onChange: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const data = useMonitorSnapshot<{ proposals: Proposal[]; nextOffset: number | null }>(
    cycleApi(sid) + "/proposals?status=pending&limit=20&offset=" + offset,
    false,
  );
  return (
    <section className="cycle-subsection">
      <h3>待人工确认的 MCP 草稿</h3>
      {data.error && (
        <p role="alert">
          {data.error} <button onClick={data.refresh}>重试读取草稿</button>
        </p>
      )}
      {!data.data && !data.error && <p role="status">正在读取草稿…</p>}
      {data.data && (
        <>
          {data.data.proposals.length ? (
            <ul className="cycle-records">
              {data.data.proposals.map((p) => (
                <Row
                  key={p.id}
                  p={p}
                  closed={closed}
                  onChange={() => {
                    setOffset(0);
                    data.refresh();
                    onChange();
                  }}
                />
              ))}
            </ul>
          ) : (
            <p>当前页没有待确认的草稿。</p>
          )}
          <div className="cycle-buttons">
            {offset > 0 && <button onClick={() => setOffset(Math.max(0, offset - 20))}>上一页草稿</button>}
            {data.data.nextOffset != null && (
              <button onClick={() => setOffset(data.data!.nextOffset!)}>下一页草稿</button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

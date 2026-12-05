import { useState } from "react";
import { sessionHref } from "../../session-data";
import { request, taskHref } from "../../task-data";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";
import { materialsHref, moment } from "./materials-data";
import { Problem, RawVersion } from "./MaterialsDesk";

type Proposal = {
  id: string;
  sessionId: string;
  runId: string;
  materialId: string;
  baseVersion: string;
  content: string;
  requestedAt: string;
  status: string;
  reason: string;
};
const api = "/api/research/material-proposals";

function ProposalRow({ value, onDecision }: { value: Proposal; onDecision: (notice: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function decide(action: "confirm" | "reject") {
    setBusy(true);
    setError("");
    try {
      await request(api + "/" + encodeURIComponent(value.id) + "/" + action, {
        method: "POST",
        headers: { "X-Research-Decision": "user" },
      });
      onDecision(action === "confirm" ? "已确认资料修改。" : "已拒绝资料修改。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能处理该提案。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <li>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>
          <strong>{value.materialId}</strong> · {moment(value.requestedAt)}
        </summary>
        {open && (
          <div>
            <p>修改理由 · {value.reason || "未记录"}</p>
            <p>
              <a href={sessionHref({ session: value.sessionId })}>所属会话</a> ·{" "}
              <a href={taskHref(value.runId, "flow")}>提出修改的研究轮次</a> ·{" "}
              <a href={materialsHref(value.materialId)}>查看当前资料</a>
            </p>
            <div className="material-version">
              提案所据版本 <code>{value.baseVersion}</code>
            </div>
            <h3>修改前原文</h3>
            <RawVersion id={value.materialId} version={value.baseVersion} />
            <h3>拟议正文</h3>
            <pre className="material-source">{value.content}</pre>
            {error && (
              <p role="alert" className="error-note">
                {error}
              </p>
            )}
            <div className="material-actions">
              <button type="button" disabled={busy} onClick={() => void decide("confirm")}>
                确认并保存修改
              </button>
              <button type="button" disabled={busy} onClick={() => void decide("reject")}>
                拒绝修改
              </button>
            </div>
          </div>
        )}
      </details>
    </li>
  );
}

export function MaterialProposals() {
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState("");
  const limit = 20;
  const data = useMonitorSnapshot<{ proposals: Proposal[]; nextOffset: number | null }>(
    api + "?" + new URLSearchParams({ status: "pending", offset: String(offset), limit: String(limit) }),
    false,
  );
  return (
    <section className="paper monitor-panel material-proposals">
      <h2>待确认的资料修改</h2>
      <Problem message={data.error} retry={data.refresh} />
      {notice && <p role="status">{notice}</p>}
      {!data.data && !data.error && <p role="status">正在读取修改提案…</p>}
      {data.data &&
        (data.data.proposals.length ? (
          <ul>
            {data.data.proposals.map((p) => (
              <ProposalRow
                key={p.id}
                value={p}
                onDecision={(message) => {
                  setNotice(message);
                  setOffset(0);
                  data.refresh();
                }}
              />
            ))}
          </ul>
        ) : (
          <p>当前没有待确认的资料修改。</p>
        ))}
      <div className="material-actions">
        {offset > 0 && (
          <button type="button" onClick={() => setOffset(Math.max(0, offset - limit))}>
            上一页提案
          </button>
        )}
        {data.data && data.data.nextOffset !== null && (
          <button type="button" onClick={() => setOffset(data.data!.nextOffset!)}>
            下一页提案
          </button>
        )}
        <button type="button" className="plain-button" disabled={data.loading} onClick={data.refresh}>
          刷新提案
        </button>
      </div>
    </section>
  );
}

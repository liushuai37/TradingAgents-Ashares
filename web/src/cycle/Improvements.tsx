import { useState, type FormEvent } from "react";
import { sessionHref } from "../session-data";
import { request, taskHref } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { cycleApi, recordedDate } from "./cycle-data";
import { useCycleWrite } from "./CycleForms";

type Sample = {
  sessionId: string;
  runId: string;
  date: string;
  reportDigest: string;
  evidence?: {
    kind: "price" | "framework";
    date: string;
    digest: string;
    source?: string;
    close?: string;
    instanceId?: string;
  };
};
type Finding = {
  id: string;
  outcome: "accept" | "reject";
  reason: string;
  recordedAt: string;
  sample: Sample;
};
type Suggestion = { index: number; text: string; decision: Finding | null };
type Verification = {
  sessionId: string;
  reviewId: string;
  suggestions: Suggestion[];
  samples: Sample[];
  hasMoreSamples: boolean;
};
function SampleLinks({ sample: s }: { sample: Sample }) {
  return (
    <p>
      {s.date} · <a href={taskHref(s.runId, "report")}>打开历史报告</a> ·{" "}
      <a href={sessionHref({ session: s.sessionId, run: s.runId })}>核对样本原始证据</a>
      <small>报告版本 {s.reportDigest}</small>
      {s.evidence && (
        <small>
          {s.evidence.date} ·{" "}
          {s.evidence.kind === "price"
            ? s.evidence.source + " · 收盘 " + s.evidence.close
            : "框架 " + s.evidence.instanceId}{" "}
          · 证据版本 {s.evidence.digest}
        </small>
      )}
    </p>
  );
}
function FindingRow({
  item,
  samples,
  path,
  reload,
}: {
  item: Suggestion;
  samples: Sample[];
  path: string;
  reload: () => void;
}) {
  const [runId, setRun] = useState("");
  const sample = samples.find((s) => s.runId === runId),
    d = item.decision;
  const write = useCycleWrite(path + "/" + item.index + "/decision", reload);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!sample) return;
    const form = new FormData(e.currentTarget);
    await write.send({
      outcome: form.get("outcome"),
      reason: String(form.get("reason") ?? "").trim(),
      sampleRunId: sample.runId,
      sampleSessionId: sample.sessionId,
    });
  }
  return (
    <li>
      <strong>{item.text}</strong>
      {d ? (
        <>
          <p>
            {d.outcome === "accept" ? "已采纳" : "已驳回"} · {recordedDate(d.recordedAt)} · {d.reason}
          </p>
          <SampleLinks sample={d.sample} />
        </>
      ) : !samples.length ? (
        <p>暂无符合条件的历史样本，可在同股、同数据模式的独立会话留存证据后再核验。</p>
      ) : (
        <form className="cycle-form" onSubmit={submit}>
          <label>
            历史验证样本
            <select required value={runId} onChange={(e) => setRun(e.target.value)}>
              <option value="">请选择独立会话中的报告</option>
              {samples.map((s) => (
                <option key={s.runId} value={s.runId}>
                  {s.date} · {s.sessionId} · {s.runId}
                </option>
              ))}
            </select>
          </label>
          {sample && <SampleLinks sample={sample} />}
          <label>
            人工核验结果
            <select name="outcome" defaultValue="" required>
              <option value="" disabled>
                选择核验结论
              </option>
              <option value="accept">采纳建议</option>
              <option value="reject">驳回建议</option>
            </select>
          </label>
          <label>
            历史证据与人工核验说明
            <textarea required maxLength={2000} name="reason" rows={2} />
          </label>
          {write.error && <p role="alert">{write.error}</p>}
          <button disabled={write.busy || !sample}>保存建议核验决定</button>
        </form>
      )}
    </li>
  );
}
export function Improvements({
  sid,
  reviewId,
  suggestions,
}: {
  sid: string;
  reviewId: string;
  suggestions: string[];
}) {
  const [open, setOpen] = useState(false);
  const path = cycleApi(sid) + "/reviews/" + encodeURIComponent(reviewId) + "/improvements";
  const result = useMonitorSnapshot<Verification>(open ? path : null, false);
  const [more, setMore] = useState<{ samples: Sample[]; hasMore: boolean; offset: number }>(),
    [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  async function loadMore() {
    if (!result.data || loading) return;
    setLoading(true);
    setError("");
    try {
      const offset = more?.offset ?? result.data.samples.length;
      const next = await request<Verification>(path + "?limit=20&offset=" + offset, { cache: "no-store" });
      if (next.sessionId !== sid || next.reviewId !== reviewId) throw new Error("样本与当前复盘不符。");
      setMore({
        samples: [...(more?.samples ?? []), ...next.samples],
        hasMore: next.hasMoreSamples,
        offset: offset + next.samples.length,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "历史样本读取失败。");
    } finally {
      setLoading(false);
    }
  }
  const samples = [
    ...new Map([...(result.data?.samples ?? []), ...(more?.samples ?? [])].map((s) => [s.runId, s])).values(),
  ];
  return (
    <section>
      <h4>改进建议</h4>
      <ul>
        {suggestions.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ul>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>历史样本核验与采纳记录</summary>
        {open && (
          <>
            {result.error && (
              <p role="alert">
                {result.error} <button onClick={result.refresh}>重试读取核验记录</button>
              </p>
            )}
            {!result.data && !result.error && <p role="status">正在读取样本与核验记录…</p>}
            {result.data &&
              (result.data.sessionId === sid && result.data.reviewId === reviewId ? (
                <ol>
                  {result.data.suggestions.map((i) => (
                    <FindingRow
                      key={i.index}
                      item={i}
                      samples={samples}
                      path={path}
                      reload={result.refresh}
                    />
                  ))}
                </ol>
              ) : (
                <p role="alert">核验记录与当前复盘不符。</p>
              ))}
            {error && <p role="alert">{error}</p>}
            {(more?.hasMore ?? result.data?.hasMoreSamples) && (
              <button type="button" disabled={loading} onClick={() => void loadMore()}>
                载入更多历史样本
              </button>
            )}
          </>
        )}
      </details>
    </section>
  );
}

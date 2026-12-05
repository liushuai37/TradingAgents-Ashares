import { type FormEvent, useRef, useState } from "react";
import { shanghaiToday } from "../dataset-query";
import { request } from "../task-data";
import { sessionHref } from "../session-data";
import {
  actionText,
  cycleApi,
  followups,
  issues,
  recordedDate,
  successfulRuns,
  type Action,
  type Cycle,
  type CycleRun,
} from "./cycle-data";

export function useCycleWrite(path: string, saved: () => void) {
  const intent = useRef<{ body: string; key: string } | null>(null),
    lock = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function send(data: object) {
    if (lock.current) return false;
    const body = JSON.stringify(data);
    if (intent.current?.body !== body) intent.current = { body, key: crypto.randomUUID() };
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Research-Decision": "user",
          "Idempotency-Key": intent.current.key,
        },
        body,
      });
      intent.current = null;
      saved();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能保存。");
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, error, send };
}
function Failure({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="error-note">
      {text}
    </p>
  ) : null;
}
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const runName = (r: CycleRun) => "第 " + r.number + " 轮 · " + r.date;
function DecisionForm({ cycle: c, imported, saved }: { cycle: Cycle; imported: boolean; saved: () => void }) {
  const [action, setAction] = useState<Action>("abstain");
  const eligible = successfulRuns(c.runs);
  const canImport = imported && action === "trade" && !eligible.length && c.evidence.trades.length > 0;
  const write = useCycleWrite(cycleApi(c.sessionId) + "/decisions", saved);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      data = new FormData(form),
      runId = field(data, "runId");
    if (await write.send({ ...(runId ? { runId } : {}), action, reason: field(data, "reason") }))
      form.reset();
  }
  return (
    <form className="cycle-form" onSubmit={submit}>
      <label>
        研究决策
        <select value={action} onChange={(e) => setAction(e.target.value as Action)}>
          <option value="abstain">放弃交易</option>
          <option value="trade">交易</option>
        </select>
      </label>
      <label>
        决策依据轮次
        <select name="runId" required={!canImport} key={String(canImport)}>
          {canImport && <option value="">依照补录成交</option>}
          {eligible.map((r) => (
            <option key={r.runId} value={r.runId}>
              {runName(r)}
            </option>
          ))}
        </select>
      </label>
      <label>
        决策理由
        <textarea name="reason" required maxLength={2000} rows={2} />
      </label>
      {!eligible.length && !canImport && <p>本会话缺少已完成的研究轮次。</p>}
      <Failure text={write.error} />
      <button type="submit" disabled={write.busy || (!eligible.length && !canImport)}>
        保存人工决策
      </button>
    </form>
  );
}
function ReviewForm({ cycle: c, saved }: { cycle: Cycle; saved: () => void }) {
  const [day, setDay] = useState(shanghaiToday());
  const decision = c.decisions.at(-1);
  const write = useCycleWrite(cycleApi(c.sessionId) + "/reviews", saved);
  if (!decision) return <p>先记录决策，再填写本次复盘。</p>;
  const decisionId = decision.id;
  const abstained = decision.action === "abstain",
    candidates = followups(c.runs, decision, day);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      data = new FormData(form);
    if (
      await write.send({
        decisionId,
        asOf: day,
        ...(abstained ? { followupRunId: field(data, "followupRunId") } : {}),
        summary: field(data, "summary"),
        issues: Object.fromEntries(Object.keys(issues).map((k) => [k, field(data, k)])),
        suggestions: field(data, "suggestions")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      })
    )
      form.reset();
  }
  return (
    <form className="cycle-form" onSubmit={submit}>
      <p>
        待复核的最新决策 · <strong>{actionText(decision.action)}</strong> ·{" "}
        {recordedDate(decision.recordedAt)} · {decision.reason}
      </p>
      <label>
        复核截止日
        <input
          type="date"
          required
          value={day}
          min={decision.researchAsOf ?? undefined}
          max={shanghaiToday()}
          onChange={(e) => setDay(e.target.value)}
        />
      </label>
      {abstained ? (
        <>
          <label>
            后续验证轮次
            <select key={decision.id + day} name="followupRunId" required>
              {candidates.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {runName(r)}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">
            {candidates.length ? (
              "验证采用所选轮次留存的行情证据。"
            ) : (
              <>
                需先在本会话完成一个较晚日期的研究轮次并留存行情证据，再选取覆盖该日的复核截止日。{" "}
                <a href={sessionHref({ session: c.sessionId })}>返回会话继续研究</a>
              </>
            )}
          </p>
        </>
      ) : (
        <p className="muted">复核以截止日的实际成交和持仓核算为准，所有关联策略清仓后可定稿。</p>
      )}
      <label>
        复盘结论
        <textarea name="summary" required maxLength={2000} rows={3} />
      </label>
      <fieldset>
        <legend>四类问题复核</legend>
        {Object.entries(issues).map(([k, title]) => (
          <label key={k}>
            {title}
            <textarea name={k} required maxLength={2000} rows={2} />
          </label>
        ))}
      </fieldset>
      <label>
        改进建议（每行一条，可选）
        <textarea name="suggestions" rows={3} />
      </label>
      <Failure text={write.error} />
      <button disabled={write.busy || (abstained && !candidates.length)}>保存复盘并留存证据</button>
    </form>
  );
}
function CloseForm({ cycle: c, saved }: { cycle: Cycle; saved: () => void }) {
  const write = useCycleWrite(cycleApi(c.sessionId) + "/close", saved);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    await write.send({ reviewId: field(data, "reviewId"), reason: field(data, "reason") });
  }
  return (
    <form className="cycle-form" onSubmit={submit}>
      <p>
        即将归档的最新复盘 · {c.reviews.at(-1)?.asOf} · {c.reviews.at(-1)?.summary}
      </p>
      <input type="hidden" name="reviewId" value={c.reviews.at(-1)?.id ?? ""} />
      <label>
        关闭理由
        <textarea name="reason" required maxLength={2000} rows={2} />
      </label>
      <label className="cycle-check">
        <input type="checkbox" required />
        我已核对复盘和关联证据，确认关闭并归档此会话。
      </label>
      <Failure text={write.error} />
      <button disabled={!c.reviews.length || write.busy}>确认关闭并留档</button>
    </form>
  );
}
export function CycleForms({
  cycle,
  imported,
  saved,
}: {
  cycle: Cycle;
  imported: boolean;
  saved: (message: string) => void;
}) {
  return (
    <div className="cycle-forms">
      <details>
        <summary>记录人工决策</summary>
        <DecisionForm cycle={cycle} imported={imported} saved={() => saved("人工决策已保存。")} />
      </details>
      <details>
        <summary>填写复盘</summary>
        <ReviewForm
          key={cycle.decisions.at(-1)?.id}
          cycle={cycle}
          saved={() => saved("复盘及该次证据已留存。")}
        />
      </details>
      {cycle.state === "reviewed" && (
        <details>
          <summary>复核后关闭会话</summary>
          <CloseForm key={cycle.reviews.at(-1)?.id} cycle={cycle} saved={() => saved("会话已关闭留档。")} />
        </details>
      )}
    </div>
  );
}

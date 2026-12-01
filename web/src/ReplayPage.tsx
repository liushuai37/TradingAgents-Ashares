import { type FormEvent, useState } from "react";
import { CandleChart } from "./CandleChart";
import { ChanlunChart } from "./ChanlunChart";
import { candlesFor } from "./evidence-bars";
import { MethodTable, SignalRows } from "./MethodReadout";
import { methodOverlay } from "./method-overlays";
import {
  type Evaluation,
  type Replay,
  reviewLink,
  shown,
  taskLabel,
  useResearchChoices,
  useSnapshot,
} from "./review-data";
import { api, request, type Task, taskHref } from "./task-data";
import "./review-desk.css";

export function EvaluationResult({ item: e }: { item: Evaluation }) {
  const s = e.summary;
  return (
    <article className="review-result">
      <h3>
        {e.horizon} 个交易日评估 · {e.symbol}
      </h3>
      <p className="muted">
        行情截至 {e.asOf} · 费用 {e.feeBps} 基点 · 滑点 {e.slippageBps} 基点
      </p>
      <dl className="review-metrics">
        {Object.entries({
          信号: s.total,
          到期: s.matured,
          待到期: s.pending,
          无法验证: s.unavailable,
          可模拟: s.simulated,
          平均观察涨跌: shown(s.meanObservedPct, "%"),
          平均情景收益: shown(s.meanScenarioPct, "%"),
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <MethodTable
        caption="逐项验证结果"
        headings={[
          "观察",
          "确认日",
          "观察基日",
          "观察期末",
          "状态",
          "观察涨跌",
          "因子调整涨跌",
          "方向验证",
          "情景买入日",
          "情景卖出日",
          "情景收益",
          "说明",
        ]}
        rows={e.rows.map((r) => [
          r.label,
          r.confirmedAt,
          r.entryDate ?? "—",
          r.exitDate ?? "—",
          { pending: "待到期", matured: "已到期", unavailable: "无法验证" }[r.status],
          shown(r.observedPct, "%"),
          shown(r.adjustedObservedPct, "%"),
          r.directionCorrect == null ? "—" : r.directionCorrect ? "吻合" : "相反",
          r.scenarioEntryDate ?? "—",
          r.scenarioExitDate ?? "—",
          shown(r.scenarioPct, "%"),
          r.reason,
        ])}
      />
      {e.workflowId === "sector-rotation" && (
        <MethodTable
          caption="行业等权比较"
          headings={["确认日", "组合有效行业", "基准有效行业", "超额（百分点）"]}
          rows={e.rows.map((r) => [
            r.confirmedAt,
            shown(r.memberCount),
            shown(r.benchmarkCount),
            shown(r.excessPp),
          ])}
        />
      )}
      {!e.rows.length && <p>这份研究没有可验证的专项信号。</p>}
      {e.notes.map((n) => (
        <p className="muted" key={n}>
          {n}
        </p>
      ))}
      <a href={reviewLink("replay", { task: e.taskId, evaluation: e.id })}>打开此评估版本</a>
    </article>
  );
}
const evaluationApi = "/api/research/evaluations";
function Evaluate({ task, tasks, savedId }: { task: Task; tasks: Task[]; savedId: string }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0),
    [chosen, setChosen] = useState(savedId);
  const history = useSnapshot<{ evaluations: Evaluation[] }>(
    evaluationApi + "?taskId=" + encodeURIComponent(task.id),
    revision,
  );
  const current = useSnapshot<Evaluation>(chosen ? evaluationApi + "/" + encodeURIComponent(chosen) : "");
  const peers = tasks.filter(
    (t) =>
      t.id !== task.id &&
      t.input.symbol === task.input.symbol &&
      t.input.mode === task.input.mode &&
      t.input.date >= task.input.date,
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const f = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const result = await request<Evaluation>(evaluationApi, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taskId: task.id,
          ...(f.get("verify") ? { verificationTaskId: f.get("verify") } : {}),
          horizon: Number(f.get("horizon")),
          feeBps: Number(f.get("fee")),
          slippageBps: Number(f.get("slip")),
        }),
      });
      setRevision((r) => r + 1);
      setChosen(result.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="paper review-section">
      <h2>战法评估</h2>
      {task.config?.workflow?.id === "chan-theory" && task.config.workflow.version === "1.0.0" && (
        <p className="ev-note">
          这份历史任务的评估使用原报告冻结的 V1 信号。资料空间规则的评估请使用 2.0.0 缠论研究任务。
        </p>
      )}
      <form className="review-form" onSubmit={submit}>
        <label>
          验证行情快照
          <select name="verify">
            <option value="">使用原研究快照</option>
            {peers.map((t) => (
              <option key={t.id} value={t.id}>
                {taskLabel(t)}
              </option>
            ))}
          </select>
        </label>
        <label>
          观察期限
          <select name="horizon" defaultValue="5">
            <option value="1">1 个交易日</option>
            <option value="5">5 个交易日</option>
          </select>
        </label>
        <label>
          费用（基点）
          <input name="fee" type="number" min="0" max="1000" step="any" defaultValue="3" required />
        </label>
        <label>
          滑点（基点）
          <input name="slip" type="number" min="0" max="1000" step="any" defaultValue="5" required />
        </label>
        <button className="primary" type="submit" disabled={busy}>
          {busy ? "正在评估…" : "评估并保存"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!!history.data?.evaluations.length && (
        <label className="review-field">
          已保存评估
          <select value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="">选择评估版本</option>
            {history.data.evaluations.map((e) => (
              <option key={e.id} value={e.id}>
                {e.asOf} · {e.horizon} 日 · 费用 {e.feeBps} / 滑点 {e.slippageBps} 基点 · {e.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
      )}
      {(current.error || history.error) && <p role="alert">{current.error || history.error}</p>}
      {current.data?.taskId === task.id && <EvaluationResult item={current.data} />}
    </section>
  );
}
export function ReplaySnapshot({ data }: { data: Replay }) {
  const [layers, setLayers] = useState(true);
  const [evidence, setEvidence] = useState("");
  return (
    <>
      <p className="muted">
        回放日 {data.asOf} · {data.workflowId} v{data.version}
      </p>
      {data.priceSeries.map((s) => {
        const candles = candlesFor(s.bars);
        const plots =
          data.workflowId === "chan-theory"
            ? []
            : data.overlays.filter((o) => o.evidenceIds.includes(s.evidence) && o.confirmedAt <= data.asOf);
        return (
          <section key={s.evidence}>
            <h3>
              {s.symbol} · {s.source} · {s.priceBasis ?? "口径未知"} · {s.evidence}
            </h3>
            {candles.length > 0 ? (
              <section aria-label="原始 K 线图">
                <h4>原始 K 线图</h4>
                {plots.length > 0 && (
                  <label className="review-check">
                    <input type="checkbox" checked={layers} onChange={(e) => setLayers(e.target.checked)} />
                    显示截至回放日确认的图层（{plots.length}）
                  </label>
                )}
                <CandleChart
                  data={candles}
                  symbol={s.symbol}
                  period="day"
                  ariaLabel={`${s.symbol} 原始 K 线图，日线截至 ${data.asOf}`}
                  studyLayers={
                    layers
                      ? plots.map((o) => ({
                          overlay: methodOverlay(o, s.evidence),
                          evidence: o.evidenceIds.join("、"),
                        }))
                      : []
                  }
                  onStudyEvidence={setEvidence}
                />
              </section>
            ) : (
              <p>该日期内尚无可绘制的日线。</p>
            )}
            <details>
              <summary>回放行情明细（{s.bars.length}）</summary>
              <MethodTable
                caption="当时可见的日线"
                headings={["日期", "开盘", "最高", "最低", "收盘", "成交量（股）"]}
                rows={s.bars.map((b) => [
                  b.date,
                  shown(b.open),
                  shown(b.high),
                  shown(b.low),
                  shown(b.close),
                  shown(b.volume),
                ])}
              />
            </details>
            {candles.length > 0 && (
              <ChanlunChart
                taskId={data.taskId}
                symbol={s.symbol}
                evidence={s.evidence}
                asOf={data.asOf}
                candles={candles}
                archived={data.workflowId === "chan-theory" && data.version === "1.0.0"}
              />
            )}
          </section>
        );
      })}
      {evidence && <p role="status">所选图层依据 {evidence}</p>}
      {!data.priceSeries.length && <p>此时点没有可用的个股日线快照。</p>}
      {data.workflowId === "chan-theory" && data.version === "1.0.0" ? (
        <details>
          <summary>原 V1 报告在此日已确认的信号（{data.signals.length}）</summary>
          <SignalRows signals={data.signals} />
        </details>
      ) : (
        <>
          <SignalRows signals={data.signals} />
          {!data.signals.length && <p>截至此日尚无已确认信号。</p>}
        </>
      )}
      <MethodTable
        caption="当时可见的观察"
        headings={["日期", "观察", "测量值", "依据"]}
        rows={data.observations.map((o) => [o.date, o.label, shown(o.value, o.unit), o.detail])}
      />
      {data.reportAvailable && <a href={taskHref(data.taskId, "report")}>查看这项研究的完整报告</a>}
    </>
  );
}
function ReplayControls({ task, tasks, params }: { task: Task; tasks: Task[]; params: URLSearchParams }) {
  const [day, setDay] = useState(params.get("asOf") || task.input.date);
  const slice = useSnapshot<Replay>(
    day ? api + "/" + task.id + "/replay?asOf=" + encodeURIComponent(day) : "",
  );
  return (
    <>
      <section className="paper review-section">
        <h2>回到研究日</h2>
        <label className="review-field">
          回放截止日
          <input type="date" value={day} max={task.input.date} onChange={(e) => setDay(e.target.value)} />
        </label>
        {slice.error ? (
          <p role="alert">{slice.error}</p>
        ) : slice.data ? (
          <ReplaySnapshot key={slice.data.asOf} data={slice.data} />
        ) : (
          <p role="status">{day ? "正在读取该日期的证据…" : "请选择日期。"}</p>
        )}
      </section>
      {day === task.input.date ? (
        <Evaluate task={task} tasks={tasks} savedId={params.get("evaluation") ?? ""} />
      ) : (
        <button type="button" className="plain-button" onClick={() => setDay(task.input.date)}>
          返回研究截止日并查看战法评估
        </button>
      )}
    </>
  );
}
export function ReplayPage({ hash }: { hash: string }) {
  const { tasks, error } = useResearchChoices(),
    params = new URLSearchParams(hash.slice(1));
  const id = params.get("task") ?? "";
  const linked = useSnapshot<Task>(id ? api + "/" + encodeURIComponent(id) : "");
  const task = tasks.find((t) => t.id === id) ?? linked.data;
  return (
    <div className="review-page">
      <header className="page-title">
        <h1>历史回放与评估</h1>
      </header>
      <section className="paper review-section">
        <label className="review-field">
          选择已完成的研究
          <select
            value={id}
            onChange={(e) => {
              window.location.hash = reviewLink("replay", { task: e.target.value });
            }}
          >
            <option value="">请选择研究记录</option>
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {taskLabel(t)}
              </option>
            ))}
          </select>
        </label>
        {error || linked.error ? <p role="alert">{error || linked.error}</p> : null}
      </section>
      {task?.status === "succeeded" && (
        <ReplayControls
          key={JSON.stringify([task.id, params.get("evaluation")])}
          task={task}
          tasks={tasks}
          params={params}
        />
      )}
    </div>
  );
}

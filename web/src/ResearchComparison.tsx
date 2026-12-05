import type { ReactNode } from "react";
import { signalLabels } from "./frameworks/automatic-signal-labels";
import { frameworkName } from "./frameworks/framework-route";
import { type HistoryRun, reportTimeLabel, signalKinds } from "./research-history";
import { modeText, taskHref } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import "./research-comparison.css";

type Judgment = Pick<
  HistoryRun,
  | "runId"
  | "sessionId"
  | "runNumber"
  | "date"
  | "symbol"
  | "mode"
  | "question"
  | "frameworks"
  | "methods"
  | "materials"
  | "signals"
  | "outcome"
  | "reportKnownAt"
  | "reportTimeBasis"
> & {
  report: { title: string | null; excerpt: string; truncated: boolean; sources: string[] } | null;
};
type Pair = { knownAt: string; left: Judgment; right: Judgment };
type Props = { left: string; right: string; backHref: string; knownAt?: string };

const outcomeLabels: Record<string, string> = {
  profit: "已实现盈利",
  loss: "已实现亏损",
  flat: "已实现持平",
  abstained: "放弃交易",
};

function PairRow({
  title,
  pair,
  render,
}: {
  title: string;
  pair: Pair;
  render: (run: Judgment, other: Judgment) => ReactNode;
}) {
  return (
    <tr>
      <th scope="row">{title}</th>
      <td>{render(pair.left, pair.right)}</td>
      <td>{render(pair.right, pair.left)}</td>
    </tr>
  );
}

function ReportCell({ run }: { run: Judgment }) {
  const r = run.report;
  if (!r) return "该知识时点没有可读取的报告";
  return (
    <>
      {r.title && <strong>{r.title}</strong>}
      {run.reportKnownAt && (
        <p>
          <small>
            {reportTimeLabel(run.reportTimeBasis)} ·{" "}
            <time dateTime={run.reportKnownAt}>{run.reportKnownAt}</time>
          </small>
        </p>
      )}
      <p className="judgment-excerpt">{r.excerpt || "未留存可摘录的正文"}</p>
      {r.truncated && <small>本页摘录前 4,000 字。</small>}
      <a href={taskHref(run.runId, "report")}>查看这轮完整报告</a>
      {r.sources.length > 0 && (
        <details>
          <summary>报告引用（{r.sources.length}）</summary>
          <ul>
            {r.sources.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function FrameworkCell({ run, other }: { run: Judgment; other: Judgment }) {
  if (!run.frameworks.length && !run.methods.length) return "未留存框架或方法版本";
  return (
    <ul>
      {run.frameworks.map((f) => {
        const same = other.frameworks.some((o) => o.observationId === f.observationId);
        const evidence =
          "/api/research/sessions/" +
          encodeURIComponent(run.sessionId) +
          "/runs/" +
          encodeURIComponent(run.runId) +
          "/frameworks/" +
          encodeURIComponent(f.instanceId);
        return (
          <li key={f.instanceId}>
            <strong>{frameworkName(f.frameworkId)}</strong> · {f.asOf}
            <br />
            {f.ruleVersion} · 行情 <code title={f.dataVersion}>{f.dataVersion.slice(0, 12)}</code>
            <br />
            <a href={evidence} target="_blank" rel="noreferrer">
              冻结观察原件
            </a>
            {same && " · 两轮相同"}
          </li>
        );
      })}
      {run.methods.map((m, i) => (
        <li key={i}>
          {m.methodId} · {m.ruleVersion}
        </li>
      ))}
    </ul>
  );
}

function MaterialCell({ run, other }: { run: Judgment; other: Judgment }) {
  if (!run.materials.length) return "没有留存本轮资料版本";
  const differences = run.materials.filter(
    (m) => !other.materials.some((r) => r.id === m.id && r.version === m.version),
  );
  return (
    <>
      <p>
        留存 {run.materials.length} 项，其中 {differences.length} 项与另一轮不同。
      </p>
      <details>
        <summary>查看资料及内容版本</summary>
        <ul>
          {run.materials.map((m) => (
            <li key={m.id}>
              {m.id} · <code title={m.version}>{m.version.slice(0, 12)}</code>
              {differences.includes(m) && <strong> · 不同</strong>}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

export function JudgmentTable({ pair }: { pair: Pair }) {
  return (
    <div className="judgment-table-wrap" tabIndex={0} role="region" aria-label="两轮研究判断对照">
      <table className="judgment-table">
        <thead>
          <tr>
            <th scope="col">对照项目</th>
            {[pair.left, pair.right].map((r) => (
              <th scope="col" key={r.runId}>
                {r.symbol} · 第 {r.runNumber} 轮<br />
                <small>
                  研究日 {r.date} · {modeText(r.mode)}
                </small>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <PairRow pair={pair} title="研究问题" render={(r) => r.question || "未记录"} />
          <PairRow pair={pair} title="当时的报告" render={(r) => <ReportCell run={r} />} />
          <PairRow
            pair={pair}
            title="框架与规则"
            render={(r, other) => <FrameworkCell run={r} other={other} />}
          />
          <PairRow
            pair={pair}
            title="研究资料"
            render={(r, other) => <MaterialCell run={r} other={other} />}
          />
          <PairRow
            pair={pair}
            title="留存信号"
            render={(r) =>
              r.signals.length ? (
                <ul>
                  {r.signals.map((s, i) => (
                    <li key={i}>
                      {signalKinds[s.kind] ?? s.kind} · {signalLabels[s.status] ?? s.status}
                    </li>
                  ))}
                </ul>
              ) : (
                "未留存匹配的信号"
              )
            }
          />
          <PairRow
            pair={pair}
            title="后续复盘"
            render={(r) =>
              r.outcome ? (
                <>
                  {outcomeLabels[r.outcome.kind] ?? r.outcome.kind}
                  {r.outcome.returnPct != null && <> · 实际收益率 {r.outcome.returnPct}%</>}
                  <br />
                  <small>复盘截至 {r.outcome.asOf}</small>
                </>
              ) : (
                "该知识时点没有关联的复核结果"
              )
            }
          />
        </tbody>
      </table>
    </div>
  );
}

export function ResearchComparison({ left, right, backHref, knownAt }: Props) {
  const params = new URLSearchParams({ left, right });
  if (knownAt) params.set("knownAt", knownAt);
  const comparison = useMonitorSnapshot<Pair>("/api/research/history/compare?" + params, false);
  return (
    <>
      <a className="text-action" href={backHref}>
        返回历史检索
      </a>
      <section className="paper session-heading">
        <h2>研究判断对照</h2>
        {comparison.error && (
          <p role="alert">
            {comparison.error} <button onClick={comparison.refresh}>重试</button>
          </p>
        )}
        {!comparison.error && !comparison.data && <p role="status">正在读取两轮研究记录…</p>}
        {comparison.data && (
          <>
            <p>
              知识截止时间{" "}
              <time dateTime={comparison.data.knownAt}>
                {new Date(comparison.data.knownAt).toLocaleString("zh-CN", {
                  timeZone: "Asia/Shanghai",
                  hour12: false,
                })}
                （上海）
              </time>
            </p>
            <JudgmentTable pair={comparison.data} />
          </>
        )}
      </section>
    </>
  );
}

export default ResearchComparison;

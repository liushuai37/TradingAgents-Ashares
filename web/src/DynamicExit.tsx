import { useState } from "react";
import { DynamicExitEditor } from "./DynamicExitEditor";
import {
  exitConditions,
  exitStates,
  type ExitData,
  type ExitRule,
  type ExitEvaluation,
  type ExitEntry,
  type ExitSource,
} from "./dynamic-exit-data";
import { inRiskScope, riskMoment, riskPath, type RiskCutoff, type RiskScope } from "./risk-data";
import { taskHref } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import "./dynamic-exit.css";

function label(record: Record<string, unknown> | null | undefined, key: string) {
  const value = record?.[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
function cutoffHref(observation: Record<string, unknown>) {
  const id = label(observation, "stateId"),
    asOf = label(observation, "asOf");
  if (observation.frameworkId !== "turtle" || !/^[0-9a-f]{64}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(asOf))
    return "";
  return (
    "/api/research/frameworks/turtle/states/" + id + "?" + new URLSearchParams({ asOf, projection: "full" })
  );
}
function Source({ source }: { source: ExitSource | null }) {
  return source ? (
    <p>
      <a href={taskHref(source.runId, "report")}>依据报告{source.runDate && " · " + source.runDate}</a>
      {" · 证据 "}
      <code>{source.evidenceId}</code>
      {source.sessionId && source.instanceId && (
        <>
          {" "}
          ·{" "}
          <a
            target="_blank"
            rel="noreferrer"
            href={
              "/api/research/sessions/" +
              encodeURIComponent(source.sessionId) +
              "/runs/" +
              encodeURIComponent(source.runId) +
              "/frameworks/" +
              encodeURIComponent(source.instanceId)
            }
          >
            报告引用的冻结观察
          </a>
        </>
      )}
    </p>
  ) : (
    <p>设置依据　人工说明</p>
  );
}
function RuleFacts({ rule }: { rule: ExitRule }) {
  return (
    <>
      <p>
        规则修订于 {riskMoment(rule.recordedAt)} · 版本{" "}
        <code title={rule.revision}>{rule.revision.slice(0, 12)}</code>
      </p>
      {rule.instanceId && (
        <p>
          实例 {rule.frameworkId === "turtle" ? "海龟交易" : rule.frameworkId} · {rule.variant} ·{" "}
          {rule.ruleVersion} · <code>{rule.instanceId}</code>
        </p>
      )}
      {rule.reason && <p>{rule.reason}</p>}
      <Source source={rule.source} />
    </>
  );
}
export function ExitEvidence({ evaluation: e }: { evaluation: ExitEvaluation }) {
  const obs = e.observation,
    ev = e.event;
  const before = ev?.before && typeof ev.before === "object" ? (ev.before as Record<string, unknown>) : null;
  const after = ev?.after && typeof ev.after === "object" ? (ev.after as Record<string, unknown>) : null;
  const eventData = after ?? before;
  const observationHref = obs ? cutoffHref(obs) : "";
  const reason = label(eventData, "reason");
  return (
    <div className="exit-evidence">
      <p>
        核对时间 {riskMoment(e.checkedAt)}
        {e.asOf && " · 评估日 " + e.asOf}
      </p>
      {e.reason && <p>{e.reason}</p>}
      {!!e.unverifiedDays?.length && (
        <p>{e.unverifiedDays.join("、")} 缺少当时可核验的归档。</p>
      )}
      {obs && (
        <p>
          框架观察 {label(obs, "asOf") || "日期未记录"} · 规则 {label(obs, "ruleVersion") || "未记录"} ·
          行情版本 <code>{label(obs, "dataVersion") || "未记录"}</code>
          {observationHref && (
            <>
              {" "}
              ·{" "}
              <a href={observationHref} target="_blank" rel="noreferrer">
                查看该版本框架观察
              </a>
            </>
          )}
        </p>
      )}
      {ev && (
        <>
          <p>
            事件 {label(ev, "tradeDate")} ·{" "}
            {({ confirmed: "已确认", revised: "已修订", withdrawn: "已撤回" } as Record<string, string>)[
              label(ev, "operation")
            ] ?? label(ev, "operation")}{" "}
            · <code>{label(ev, "eventId")}</code>
          </p>
          {eventData && (
            <p>
              {reason && (exitConditions[reason as keyof typeof exitConditions] ?? reason)}
              {label(eventData, "price") && " · 后复权策略价格 " + label(eventData, "price") + " 元"}
              {label(eventData, "unitsBefore") &&
                label(eventData, "unitsAfter") &&
                " · 假设单位 " + label(eventData, "unitsBefore") + " → " + label(eventData, "unitsAfter")}
            </p>
          )}
        </>
      )}
      {e.alertId && (
        <p>
          报警编号 <code>{e.alertId}</code>
        </p>
      )}
      {e.relatedAlertId && (
        <p>
          关联的原报警 <code>{e.relatedAlertId}</code>
        </p>
      )}
      {!e.alertId && e.activeAlertId && (
        <p>
          仍有效的报警 <code>{e.activeAlertId}</code>
          {e.activeAlertAt && " · 首次触发 " + riskMoment(e.activeAlertAt)}
        </p>
      )}
      {(ev || obs) && (
        <details>
          <summary>查看当次证据原文</summary>
          <pre>{JSON.stringify({ observation: obs, event: ev }, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}
export function ExitHistoryRow({ row }: { row: ExitEntry }) {
  const isRule = row.type === "rule";
  const title =
    row.type === "rule"
      ? row.condition
        ? "规则修订 · " + exitConditions[row.condition]
        : "清除动态条件"
      : (row.type === "alert" ? "报警 · " : "评估 · ") + (exitStates[row.state] ?? row.state);
  return (
    <li>
      <details>
        <summary>
          {title} · {riskMoment(row.recordedAt)}
        </summary>
        {row.type === "rule" ? <RuleFacts rule={row} /> : <ExitEvidence evaluation={row} />}
        <p>
          持仓周期 <code>{row.cycleId}</code> · 修订版本 <code>{row.revision}</code> ·{" "}
          {isRule ? "规则" : "记录"}编号 <code>{row.id}</code>
        </p>
      </details>
    </li>
  );
}
function ExitHistory({ data, scope }: { data: ExitData; scope: RiskScope }) {
  const [page, setPage] = useState<{ offset: number; cutoff: RiskCutoff }>();
  const archived = page ? { ...scope, cutoff: page.cutoff } : scope;
  const reading = useMonitorSnapshot<ExitData>(
    page ? riskPath(archived, page.offset, "exit-condition") : null,
    false,
  );
  const shown = page ? reading.data : data;
  if (shown && !inRiskScope(shown, archived)) return <p role="alert">返回的历史记录不属于所选时点或持仓。</p>;
  const offset = page?.offset ?? 0,
    cutoff = page?.cutoff ?? scope.cutoff ?? { asOf: data.asOf, knownAt: data.knownAt };
  return (
    <details className="exit-log">
      <summary>动态条件变更、评估与报警</summary>
      {reading.error && (
        <p role="alert">
          {reading.error}{" "}
          <button type="button" onClick={reading.refresh}>
            重新读取记录
          </button>
        </p>
      )}
      {!shown && !reading.error && <p role="status">正在读取记录…</p>}
      {shown &&
        (shown.history.length ? (
          <ol className="risk-log">
            {shown.history.map((row) => (
              <ExitHistoryRow key={row.type + row.id} row={row} />
            ))}
          </ol>
        ) : (
          <p>截至此时没有动态条件变更、评估或报警。</p>
        ))}
      {(offset > 0 || shown?.nextOffset != null) && (
        <nav className="risk-actions" aria-label="动态条件记录分页">
          {offset > 0 && (
            <button type="button" onClick={() => setPage({ offset: Math.max(0, offset - 20), cutoff })}>
              上一页记录
            </button>
          )}
          <span>第 {Math.floor(offset / 20) + 1} 页</span>
          {shown?.nextOffset != null && (
            <button type="button" onClick={() => setPage({ offset: shown.nextOffset!, cutoff })}>
              下一页记录
            </button>
          )}
          {page && !scope.cutoff && (
            <button type="button" onClick={() => setPage(undefined)}>
              查看最新动态条件记录
            </button>
          )}
        </nav>
      )}
    </details>
  );
}
export function DynamicExit({ scope }: { scope: RiskScope }) {
  const read = useMonitorSnapshot<ExitData>(riskPath(scope, 0, "exit-condition"), !scope.cutoff);
  const data = read.data;
  if (data && !inRiskScope(data, scope))
    return <p role="alert">动态退出条件的账号、股票、策略或截止时刻与当前页面不符。</p>;
  return (
    <section className="paper risk-panel exit-panel">
      <h2>动态研究退出条件</h2>
      <p>框架触发时记录退出提醒，实际成交另行登记。</p>
      {read.error && (
        <p role="alert">
          {read.error}{" "}
          <button type="button" onClick={read.refresh}>
            重新读取退出条件
          </button>
        </p>
      )}
      {!data && !read.error && <p role="status">正在读取框架条件与评估…</p>}
      {data && (
        <>
          <dl className="risk-facts">
            <div>
              <dt>监控条件</dt>
              <dd>{data.rule?.condition ? exitConditions[data.rule.condition] : "未设置"}</dd>
            </div>
            <div>
              <dt>评估状态</dt>
              <dd>
                {data.positionVerified === false ? "持仓数量待核实" : (exitStates[data.state] ?? data.state)}
              </dd>
            </div>
          </dl>
          {data.stateReason && <p>{data.stateReason}</p>}
          {data.rule && <RuleFacts rule={data.rule} />}
          {data.lastEvaluation && (
            <details>
              <summary>
                最近一次判定与证据
                {!!data.lastEvaluation.unverifiedDays?.length &&
                  `（${data.lastEvaluation.unverifiedDays.length} 个交易日未核验）`}
              </summary>
              <ExitEvidence evaluation={data.lastEvaluation} />
            </details>
          )}
          {!scope.cutoff && <DynamicExitEditor data={data} scope={scope} refresh={read.refresh} />}
          <ExitHistory data={data} scope={scope} />
        </>
      )}
    </section>
  );
}

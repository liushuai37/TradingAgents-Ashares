import { useState } from "react";
import { coverageLabels, type DisclosureData, type DisclosureRecord } from "./portfolio-disclosure-data";
import { accountName, inRiskScope, riskMoment, riskPath, type RiskCutoff, type RiskScope } from "./risk-data";
import { sessionHref } from "./session-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import "./portfolio-disclosures.css";

const recordLabels = {
  baseline: "持仓基线",
  alert: "严重意见提醒",
  revised: "意见修订",
  withdrawn: "撤回原提醒",
  missing: "本次来源未返回，待核实",
  restored: "来源重新返回原意见",
} as const;

function Stamp({ at }: { at: string }) {
  return (
    <time dateTime={at} title={at}>
      {riskMoment(at)}
    </time>
  );
}

export function DisclosureEvidence({ record: r }: { record: DisclosureRecord }) {
  const missing = r.absent || r.status === "missing";
  const status = missing ? recordLabels.missing : recordLabels[r.status];
  return (
    <article className="disclosure-record">
      <p>
        <strong>
          {missing && "上次意见 · "}
          {r.opinion}
        </strong>{" "}
        · {status}
      </p>
      <p>
        {missing
          ? r.classification
            ? "上次重大意见待核实。下方保留当时的原文。"
            : "下方保留上次可核验的原文。"
          : r.classification === "adverse"
            ? "命中严重审计意见 · 否定意见"
            : r.classification === "disclaimer"
              ? "命中严重审计意见 · 无法表示意见"
              : "此版意见未命中监控条件"}
      </p>
      <p>
        报告期末 {r.endDate} · 公告日 {r.annDate}（精确到日）
        {r.announcementRelation === "same_day" && " · 与开仓同日，先后未知"}
      </p>
      <p>
        系统首次可见 <Stamp at={r.firstSeenAt} /> · 持仓记录时间 <Stamp at={r.recordedAt} />
      </p>
      {r.riskSince && (
        <p>
          原重大意见首次提示 <Stamp at={r.riskSince} />
        </p>
      )}
      <details>
        <summary>核对审计原始行与版本</summary>
        <p>
          {r.symbol} · {r.strategy} · 记录时持仓 {r.quantity} 股
        </p>
        <p>
          来源 {r.sourceName && r.sourceName !== r.source && `${r.sourceName} · `}
          <code>{r.source}</code>
          {missing ? " · 本次查询版本 " : " · 数据版本 "}
          <code>{r.dataVersion}</code>
        </p>
        <p>
          记录 <code>{r.id}</code> · 持仓周期 <code>{r.cycleId}</code>
        </p>
        {r.availableAt && (
          <p>
            来源归档可用时间 <Stamp at={r.availableAt} />
          </p>
        )}
        {missing && r.rawDataVersion && (
          <p>
            上次原始行版本 <code>{r.rawDataVersion}</code>
            {r.rawAvailableAt && (
              <>
                {" "}
                · 来源归档可用时间 <Stamp at={r.rawAvailableAt} />
              </>
            )}
          </p>
        )}
        {r.requestId && (
          <p>
            来源查询编号 <code>{r.requestId}</code>
          </p>
        )}
        {r.priorId && (
          <p>
            上一版记录 <code>{r.priorId}</code>
          </p>
        )}
        {r.alertId && (
          <p>
            提醒编号 <code>{r.alertId}</code>
          </p>
        )}
        {r.relatedAlertId && (
          <p>
            关联的原提醒 <code>{r.relatedAlertId}</code>
          </p>
        )}
        {r.sessionId && (
          <p>
            <a href={sessionHref({ session: r.sessionId })}>查看所属持仓会话</a>
          </p>
        )}
        <pre>{JSON.stringify(r.raw, null, 2)}</pre>
      </details>
    </article>
  );
}

export function DisclosureReading({ data }: { data: DisclosureData }) {
  const c = data.coverage;
  return (
    <>
      <p>
        {accountName(data.mode)} · {data.symbol} · {data.strategy} ·{" "}
        {data.positionVerified ? `${data.quantity} 股` : "持仓数量待核实"}
      </p>
      <dl className="risk-facts">
        <div>
          <dt>审计意见来源</dt>
          <dd>
            财务审计意见 <code>{c.source}</code>
          </dd>
        </div>
        <div>
          <dt>采集覆盖</dt>
          <dd>{coverageLabels[c.state] ?? c.state}</dd>
        </div>
      </dl>
      {c.reason && <p>{c.reason}</p>}
      {c.lastState && <p>上次采集状态 · {coverageLabels[c.lastState] ?? c.lastState}</p>}
      {data.stateReason && data.stateReason !== c.reason && <p>{data.stateReason}</p>}
      {c.from && c.to && (
        <p>
          查询公告日 {c.from} 至 {c.to}
          {c.count != null && ` · 返回 ${c.count} 行`}
        </p>
      )}
      {c.checkedAt && (
        <p>
          最近核验 <Stamp at={c.checkedAt} />
        </p>
      )}
      {c.firstSeenAt && (
        <p>
          本次来源结果首次可见 <Stamp at={c.firstSeenAt} />
        </p>
      )}
      {c.dataVersion && (
        <p>
          来源数据版本 <code>{c.dataVersion}</code>
        </p>
      )}
      {c.requestId && (
        <p>
          最近来源查询 <code>{c.requestId}</code>
          {c.sourceName && ` · ${c.sourceName}`}
        </p>
      )}
      <h3>持仓期间留存的审计意见</h3>
      {data.records.length ? (
        <ol className="risk-log">
          {data.records.map((r) => (
            <li key={r.id}>
              <DisclosureEvidence record={r} />
            </li>
          ))}
        </ol>
      ) : (
        <p>截至此时，该策略没有留存审计意见。</p>
      )}
    </>
  );
}

export function PortfolioDisclosures({ scope }: { scope: RiskScope }) {
  const [page, setPage] = useState<{ offset: number; cutoff: RiskCutoff }>();
  const frozen = page ? { ...scope, cutoff: page.cutoff } : scope;
  const offset = page?.offset ?? 0;
  const read = useMonitorSnapshot<DisclosureData>(riskPath(frozen, offset, "disclosures"), !frozen.cutoff);
  const data = read.data;
  if (data && !inRiskScope(data, frozen))
    return <p role="alert">审计披露与所选账户、股票、策略或截止时点不符。</p>;
  const cutoff = frozen.cutoff ?? (data && { asOf: data.asOf, knownAt: data.knownAt });
  return (
    <section className="paper risk-panel disclosure-panel">
      <h2>重大风险披露</h2>
      <p>监控审计报告中的否定意见和无法表示意见。公告日与系统首次可见时间分别记录。</p>
      {read.error && (
        <p role="alert">
          读取审计披露失败。{read.error}{" "}
          <button type="button" onClick={read.refresh}>
            重新读取
          </button>
        </p>
      )}
      {!data && !read.error && <p role="status">正在核对审计披露…</p>}
      {data && <DisclosureReading data={data} />}
      {(offset > 0 || data?.nextOffset != null) && cutoff && (
        <nav className="risk-actions" aria-label="审计记录分页">
          {offset > 0 && (
            <button type="button" onClick={() => setPage({ offset: Math.max(0, offset - 20), cutoff })}>
              上一页
            </button>
          )}
          <span>
            第 {Math.floor(offset / 20) + 1} 页 · 截止 <Stamp at={cutoff.knownAt} />
          </span>
          {data?.nextOffset != null && (
            <button type="button" onClick={() => setPage({ offset: data.nextOffset!, cutoff })}>
              下一页
            </button>
          )}
        </nav>
      )}
      {page && !scope.cutoff && (
        <button type="button" onClick={() => setPage(undefined)}>
          返回最新披露
        </button>
      )}
    </section>
  );
}

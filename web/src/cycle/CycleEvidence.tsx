import { useState, type ReactNode } from "react";
import { sessionHref } from "../session-data";
import { taskHref } from "../task-data";
import { reviewLink } from "../review-data";
import { DisclosureEvidence } from "../PortfolioDisclosures";
import { AnnouncementEvidence } from "../PortfolioAnnouncements";
import { announcementCoverageLabels } from "../portfolio-announcement-data";
import { coverageLabels, type CycleDisclosureCoverage } from "../portfolio-disclosure-data";
import { riskMoment } from "../risk-data";
import { type Evidence, type Metrics } from "./cycle-data";

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
const unit = (value: number | null, suffix: string) =>
  value == null ? "数据不足" : number.format(value) + suffix;

export function CycleMetrics({ metrics: m }: { metrics: Metrics }) {
  const [limit, setLimit] = useState(20);
  if (m.status === "no_trades") return <p>截至 {m.asOf} 未记录实际成交。</p>;
  const d = m.drawdown;
  return (
    <div className="cycle-metrics">
      <p className="muted">
        核算截止 {m.asOf}
        {m.period.start && (
          <>
            {" "}
            · 持仓区间 {m.period.start} 至 {m.period.end}
          </>
        )}
      </p>
      <dl className="cycle-facts">
        {Object.entries({
          总盈亏: unit(m.totals.pnl, " 元"),
          收益率: unit(m.totals.returnPct, "%"),
          已实现盈亏: unit(m.totals.realized, " 元"),
          实际费用: unit(m.totals.fees, " 元"),
          持仓时间: unit(m.totals.holdingDays, " 天"),
          剩余持仓: unit(m.totals.quantity, " 股"),
          最大回撤: unit(d.maxPct, "%"),
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {d.peakDate && d.troughDate && (
        <p>
          回撤高点 {d.peakDate}
          {d.peakBasis === "opening_reserve" ? "（开仓前准备金）" : ""}，低点 {d.troughDate}。
        </p>
      )}
      {m.issues.length > 0 && (
        <div className="cycle-coverage">
          <strong>核算覆盖缺口</strong>
          <ul>
            {m.issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </div>
      )}
      {m.strategies.length > 0 && (
        <details>
          <summary>按策略核对盈亏（{m.strategies.length}）</summary>
          <div className="session-trade-table">
            <table>
              <thead>
                <tr>
                  {["策略", "剩余股数", "盈亏", "收益率", "持仓时间"].map((x) => (
                    <th key={x}>{x}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {m.strategies.map((s) => (
                  <tr key={s.strategy}>
                    <td>{s.strategy}</td>
                    <td>{unit(s.quantity, " 股")}</td>
                    <td>{unit(s.pnl, " 元")}</td>
                    <td>{unit(s.returnPct, "%")}</td>
                    <td>{unit(s.holdingDays, " 天")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {m.equityPath.length > 0 && (
        <details>
          <summary>持仓期间每日权益（{m.equityPath.length} 日）</summary>
          <div className="session-trade-table">
            <table>
              <thead>
                <tr>
                  {["日期", "剩余股数", "收盘价", "权益", "行情来源"].map((x) => (
                    <th key={x}>{x}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {m.equityPath.slice(0, limit).map((p) => (
                  <tr key={p.date}>
                    <td>{p.date}</td>
                    <td>{p.quantity}</td>
                    <td>
                      {p.mark?.price != null ? unit(p.mark.price, " 元") : p.quantity ? "缺行情" : "已清仓"}
                    </td>
                    <td>{unit(p.equity, " 元")}</td>
                    <td>{p.mark?.source || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {limit < m.equityPath.length && <button onClick={() => setLimit(limit + 20)}>再显示 20 日</button>}
        </details>
      )}
      <details>
        <summary>核算方法</summary>
        <ul>
          {Object.entries(m.methodology)
            .filter(([k]) => k !== "currency")
            .map(([k, v]) => (
              <li key={k}>{v}</li>
            ))}
        </ul>
      </details>
    </div>
  );
}
function Sources<T>({ label, items, show }: { label: string; items: T[]; show: (v: T) => ReactNode }) {
  const [limit, setLimit] = useState(15);
  return (
    <details>
      <summary>
        {label}（{items.length}）
      </summary>
      {items.length > 0 ? (
        <ul>
          {items.slice(0, limit).map((v, i) => (
            <li key={i}>{show(v)}</li>
          ))}
        </ul>
      ) : (
        <p>没有留存记录。</p>
      )}
      {limit < items.length && (
        <button type="button" onClick={() => setLimit(limit + 15)}>
          显示更多{label}
        </button>
      )}
    </details>
  );
}
export function CycleEvidence({ sid, evidence: e }: { sid: string; evidence: Evidence }) {
  const journal = (run: string, label: string) => <a href={sessionHref({ session: sid, run })}>{label}</a>;
  return (
    <div className="cycle-evidence">
      {e.knownAt && <p>证据记录时点 {e.knownAt}</p>}
      {e.coverage?.initialSignal === "unrecorded" && <p>未记录初始信号。</p>}
      <Sources
        label="历次研究与报告"
        items={e.runs}
        show={(r) => (
          <>
            {journal(r.runId, "第 " + r.number + " 轮 · " + r.date)}{" "}
            {r.reportAvailable && <a href={taskHref(r.runId, "report")}>查看报告</a>}
            {r.materialCoverage === "unrecorded" && " · 当时未记录资料版本"}
          </>
        )}
      />
      <Sources
        label="初始与后续信号"
        items={e.signals}
        show={(s) => (
          <>
            {s.day} · {s.strategy || s.ruleId} {s.revision != null && "· 规则版本 " + s.revision} · {s.id}
            {s.knownAt && " · " + s.knownAt} {journal(s.runId, "查看信号研究")}
          </>
        )}
      />
      <Sources
        label="框架及观察版本"
        items={e.frameworks}
        show={(f) => (
          <>
            {f.instanceId} {f.observationId} {journal(f.runId, "查看本轮观察")}
          </>
        )}
      />
      <Sources
        label="资料版本"
        items={e.materials}
        show={(m) => (
          <>
            {m.materialId} · {m.version} {journal(m.runId, "查看资料原文")}
          </>
        )}
      />
      <Sources
        label="研究时的行情与证据"
        items={e.observations}
        show={(o) => (
          <>
            {o.asOf} · {o.source || o.kind} {o.evidence}{" "}
            {o.observation && " · " + o.observation.date + " 收盘 " + o.observation.close}{" "}
            {journal(o.runId, "记录 " + o.seq)}
          </>
        )}
      />
      <Sources
        label="实际成交"
        items={e.trades}
        show={(t) => (
          <>
            {t.date} {t.time} · {t.strategy || "策略未记录"} · {t.side === "buy" ? "买入" : "卖出"}{" "}
            {t.quantity} 股 × {t.price} 元 · 费用 {t.fees} 元
          </>
        )}
      />
      <Sources
        label="后续研究验证"
        items={e.evaluations ?? []}
        show={(v) => (
          <>
            {v.asOf} ·{" "}
            <a href={reviewLink("replay", { task: v.runId, evaluation: v.id })}>查看留存的验证结果</a> ·{" "}
            {journal(v.verificationRunId, "查看验证轮次")}
          </>
        )}
      />
      <Sources
        label="驾驶舱快照"
        items={e.cockpits}
        show={(c) => (
          <>
            {c.snapshotId} {c.runId && <a href={taskHref(c.runId, "report")}>从报告打开该轮驾驶舱快照</a>}
          </>
        )}
      />
      {e.disclosureCoverage ? (
        <Sources
          label="各持仓周期的审计披露覆盖"
          items={e.disclosureCoverage}
          show={(item) => <CycleCoverage item={item} />}
        />
      ) : (
        e.trades.length > 0 && <p>该次复盘未留存各持仓周期的审计披露覆盖。</p>
      )}
      {e.announcementCoverage ? (
        <Sources label="各持仓周期的公告采集覆盖" items={e.announcementCoverage}
          show={(item) => <CycleCoverage item={item} labels={announcementCoverageLabels} />} />
      ) : (
        e.trades.length > 0 && <p>该次复盘未留存各持仓周期的公告采集覆盖。</p>
      )}
      <Sources
        label="风险提示"
        items={e.monitorAlerts}
        show={(s) => (
          <>
            {s.day} · {s.strategy && s.strategy + " · "}
            {(s.source === "disclosure_coverage" || s.source === "announcement_coverage" ||
              (s.riskEvidence && ("disclosureCoverage" in s.riskEvidence || "announcementCoverage" in s.riskEvidence))) &&
              "采集覆盖提醒 · "}
            {s.message || s.kind} {s.count != null && "（" + s.count + "）"}
            <AlertEvidence alert={s} />
          </>
        )}
      />
    </div>
  );
}

function AlertEvidence({ alert }: { alert: Evidence["monitorAlerts"][number] }) {
  const evidence = alert.riskEvidence;
  if (!evidence || "disclosureCoverage" in evidence) return null;
  if ("announcementCoverage" in evidence) return (
    <details>
      <summary>查看当时留存的公告采集覆盖</summary>
      <CycleCoverage item={evidence.announcementCoverage} labels={announcementCoverageLabels} />
    </details>
  );
  if ("announcement" in evidence) return (
    <details><summary>查看当时留存的公告证据</summary><AnnouncementEvidence record={evidence.announcement} /></details>
  );
  if ("disclosure" in evidence) return (
    <details><summary>查看当时留存的审计披露</summary><DisclosureEvidence record={evidence.disclosure} /></details>
  );
  return (
    <details>
      <summary>查看触发时规则和证据</summary>
      <p>核验时间 {alert.firstAt} · {alert.relatedAlertId ? "关联原提醒 " + alert.relatedAlertId : "提醒 " + alert.alertId}</p>
      <pre>{JSON.stringify(evidence, null, 2)}</pre>
    </details>
  );
}

function CycleCoverage({ item, labels = coverageLabels }: {
  item: CycleDisclosureCoverage; labels?: Record<keyof typeof coverageLabels, string>;
}) {
  const c = item.coverage;
  const at = (value: string) => (
    <time dateTime={value} title={value}>
      {/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : riskMoment(value)}
    </time>
  );
  return (
    <>
      <strong>
        {item.symbol} · {item.strategy} · {labels[c.state] ?? c.state}
      </strong>
      <p>
        开仓 {at(item.openedAt)} · {item.closedAt ? <>清仓 {at(item.closedAt)}</> : "截至复盘时仍持仓"}
      </p>
      {c.reason && <p>{c.reason}</p>}
      {c.checkedAt && <p>最近核验 {at(c.checkedAt)}</p>}
      {c.firstSeenAt && <p>本次来源结果首次可见 {at(c.firstSeenAt)}</p>}
      {c.linkedAt && c.linkedAt !== c.checkedAt && <p>回执关联此持仓 {at(c.linkedAt)}</p>}
      {c.from && c.to && (
        <p>
          查询公告日 {c.from} 至 {c.to}
          {c.count != null && ` · 返回 ${c.count} 行`}
        </p>
      )}
      {c.availableAt && <p>来源归档可用时间 {at(c.availableAt)}</p>}
      {c.lastState && <p>上次采集状态 · {labels[c.lastState] ?? c.lastState}</p>}
      <p>
        持仓周期 <code>{item.cycleId}</code> · 来源 <code>{c.source}</code>
        {c.dataVersion && (
          <>
            {" "}
            · 数据版本 <code>{c.dataVersion}</code>
          </>
        )}
      </p>
    </>
  );
}

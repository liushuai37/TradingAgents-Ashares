import { announcementCoverageLabels, announcementHref, type AnnouncementData, type AnnouncementRecord } from "./portfolio-announcement-data";
import { PagedRiskSection, RiskTime } from "./PagedRiskSection";
import { accountName, type RiskScope } from "./risk-data";
import { sessionHref } from "./session-data";
import "./portfolio-disclosures.css";

const recordLabels = {
  baseline: "开仓基线",
  alert: "重大公告提醒",
  revised: "公告记录修订",
  withdrawn: "撤回原提醒",
  missing: "本次采集未返回，待核实",
  restored: "来源重新返回公告",
};

export function AnnouncementEvidence({ record: r }: { record: AnnouncementRecord }) {
  const url = announcementHref(r.url);
  return (
    <article className="disclosure-record">
      <strong>{r.title}</strong>
      <p>公告证券 {r.name && r.name + " · "}{r.symbol} · 标题分类 {r.classificationLabel || "未分类"}</p>
      <p>{recordLabels[r.status] ?? r.status} · 公告日 {r.annDate}（精确到日）
        {r.announcementRelation === "same_day" && " · 与开仓同日，先后未知"}</p>
      {r.absent && <p>下方保留上次来源返回的原文，当前状态待核实。</p>}
      <p>系统首次可见 <RiskTime at={r.firstSeenAt} /> · 持仓记录时间 <RiskTime at={r.recordedAt} /></p>
      <p>{url ? <a href={url} target="_blank" rel="noopener noreferrer">打开公告原文</a> : "来源未提供可打开的公告地址"}</p>
      <details>
        <summary>核对公告原始行与版本</summary>
        <p>{r.strategy} · 记录时持仓 {r.quantity} 股 · 持仓周期 <code>{r.cycleId}</code></p>
        <p>来源 {r.sourceName && r.sourceName + " · "}<code>{r.source}</code> · {r.absent ? "本次查询版本" : "数据版本"} <code>{r.dataVersion}</code></p>
        {r.recTime && <p>来源记录时间 {r.recTime}</p>}
        {r.availableAt && <p>来源归档可用时间 <RiskTime at={r.availableAt} /></p>}
        {r.rawDataVersion && r.rawDataVersion !== r.dataVersion && <p>上次原始行版本 <code>{r.rawDataVersion}</code></p>}
        {r.rawAvailableAt && r.rawAvailableAt !== r.availableAt && <p>上次原始行归档可用时间 <RiskTime at={r.rawAvailableAt} /></p>}
        {r.requestId && <p>来源查询编号 <code>{r.requestId}</code></p>}
        {r.priorId && <p>上一版记录 <code>{r.priorId}</code></p>}
        {r.alertId && <p>提醒编号 <code>{r.alertId}</code></p>}
        {r.relatedAlertId && <p>关联的原提醒 <code>{r.relatedAlertId}</code></p>}
        {r.sessionId && <p><a href={sessionHref({ session: r.sessionId })}>查看所属持仓会话</a></p>}
        <pre>{JSON.stringify(r.raw, null, 2)}</pre>
      </details>
    </article>
  );
}

export function AnnouncementCoverage({ coverage: c }: { coverage: AnnouncementData["coverage"] }) {
  return (
    <>
      <dl className="risk-facts">
        <div><dt>公告来源</dt><dd>{c.sourceName && c.sourceName + " · "}<code>{c.source}</code></dd></div>
        <div><dt>采集覆盖</dt><dd>{announcementCoverageLabels[c.state] ?? c.state}</dd></div>
      </dl>
      {c.reason && <p>{c.reason}</p>}
      {c.lastState && <p>上次采集状态 · {announcementCoverageLabels[c.lastState] ?? c.lastState}</p>}
      {c.from && c.to && <p>查询公告日 {c.from} 至 {c.to}{c.count != null && ` · 返回 ${c.count} 行`}</p>}
      {c.checkedAt && <p>最近核验 <RiskTime at={c.checkedAt} /></p>}
      {c.firstSeenAt && <p>本次来源结果首次可见 <RiskTime at={c.firstSeenAt} /></p>}
      {c.availableAt && <p>来源归档可用时间 <RiskTime at={c.availableAt} /></p>}
      {c.dataVersion && <p>来源数据版本 <code>{c.dataVersion}</code></p>}
      {c.requestId && <p>来源查询编号 <code>{c.requestId}</code></p>}
    </>
  );
}

export function AnnouncementReading({ data }: { data: AnnouncementData }) {
  return (
    <>
      <p>{accountName(data.mode)} · {data.symbol} · {data.strategy} · {data.positionVerified ? data.quantity + " 股" : "持仓数量待核实"}</p>
      <AnnouncementCoverage coverage={data.coverage} />
      {data.stateReason && data.stateReason !== data.coverage.reason && <p>{data.stateReason}</p>}
      <h3>持仓期间留存的公告</h3>
      {data.records.length ? (
        <ol className="risk-log">{data.records.map((r) => <li key={r.id}><AnnouncementEvidence record={r} /></li>)}</ol>
      ) : <p>截至此时，该策略没有留存公告。</p>}
    </>
  );
}

export function PortfolioAnnouncements({ scope }: { scope: RiskScope }) {
  return (
    <PagedRiskSection<AnnouncementData> scope={scope} resource="announcements" title="持仓重大公告" label="公告"
      intro="按公告原始标题识别持仓公司的风险警示、退市及立案调查等事项。打开原文可核对涉及对象与公告内容。">
      {(data) => <AnnouncementReading data={data} />}
    </PagedRiskSection>
  );
}

import { useState } from "react";
import { frameworkName } from "./framework-route";
import { momentText, type AccountMode } from "../cockpit/cockpit-data";
import { sessionsApi } from "../session-data";
import { announcementHref } from "../portfolio-announcement-data";
import { taskHref } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { signalLabels } from "./automatic-signal-labels";
import "./automatic-evidence.css";

type Source = {
  runId?: string;
  sourceKind?: string;
  notice?: {
    raw: { title: string; url: string; ts_code: string; ann_date: string; name: string | null; rec_time: string | null };
    availableAt: string; checkedAt: string; dataVersion: string;
  };
  instanceId?: string;
  observationId?: string;
  evidence: string;
  source: string;
  asOf: string;
  summary: string;
};
type Trigger = {
  id: string;
  mode: AccountMode;
  strategy: string;
  sourceObservationId?: string | null;
  signal: {
    symbol: string;
    tradeDate: string;
    kind: string;
    operation: string;
    confirmedAt: string;
    knownAt: string;
    sourceRef: {
      dataVersion: string;
      objectId: string;
      ruleVersion?: string;
      stateId?: string;
      generation?: number;
      eventSeq?: number;
    };
  };
  frameworks: {
    instanceId: string;
    frameworkId: string;
    period: string;
    triggered: boolean;
    status: string;
    observationId?: string;
  }[];
  dimensions: {
    dimension: string;
    label: string;
    status: string;
    sources: Source[];
  }[];
};
type Response = { sessionId: string; anchorRunId: string; asOf: string; coverage: string; trigger: Trigger | null };
type Identity = {
  sessionId: string;
  runId: string;
  asOf: string;
  eventId: string;
  symbol: string;
  mode: AccountMode;
};

export function TriggerFacts({ data, identity }: { data: Response; identity: Identity }) {
  const t = data.trigger;
  if (data.anchorRunId !== identity.runId || data.sessionId !== identity.sessionId || data.asOf !== identity.asOf ||
      (t && (t.id !== identity.eventId || t.signal.symbol !== identity.symbol || t.mode !== identity.mode ||
        t.signal.tradeDate !== identity.asOf))) {
    return <p role="alert">存档与当前研究不匹配。</p>;
  }
  if (!t || data.coverage !== "captured") return <p>该轮研究未留存触发证据。</p>;
  const s = t.signal;
  const sector = s.kind === "sectorTopEntry" || s.kind === "sectorTopExit";
  const ref = s.sourceRef;
  return <div className="trigger-facts">
    <p><strong>{t.strategy}</strong>　{s.symbol} · {t.mode === "offline" ? "离线演练" : "正式账户"}</p>
    <dl className="fact-list">
      <div><dt>框架信号</dt><dd>{signalLabels[s.kind] ?? s.kind} · {signalLabels[s.operation] ?? s.operation}</dd></div>
      <div><dt>{sector ? "轮动信号确认时间" : s.kind === "dragonListing" ? "披露信号确认时间" : "结构确认时间"}</dt><dd>{momentText(s.confirmedAt)}</dd></div>
      <div><dt>信号可知时间</dt><dd>{momentText(s.knownAt)}</dd></div>
      <div><dt>来源数据版本</dt><dd>{ref.dataVersion}</dd></div>
      <div><dt>{sector ? "轮动事件" : s.kind === "dragonListing" ? "披露对象" : "结构对象"}</dt><dd>{ref.objectId}</dd></div>
      {ref.ruleVersion && <div><dt>计算规则</dt><dd>{ref.ruleVersion}</dd></div>}
      {ref.generation !== undefined && <div><dt>重建代次</dt><dd>{ref.generation}</dd></div>}
      {ref.eventSeq !== undefined && <div><dt>来源事件序号</dt><dd>{ref.eventSeq}</dd></div>}
    </dl>
    {t.sourceObservationId && <p>
      <a target="_blank" rel="noreferrer" href={sessionsApi + "/" + encodeURIComponent(identity.sessionId) +
        "/runs/" + encodeURIComponent(identity.runId) + "/trigger-observation"}>打开触发时的完整框架观察（JSON）</a>
      <small>快照摘要 {t.sourceObservationId}</small>
    </p>}
    <h3>本轮研究范围</h3>
    <ul>{t.frameworks.map(f => <li key={f.instanceId}>
      {frameworkName(f.frameworkId)} · {f.period === "1d" ? "日线" : f.period === "1m" ? "1 分钟" : f.period === "disclosure" ? "披露驱动" : f.period}
      {" · "}{f.triggered ? "本次触发" : f.frameworkId==="price-evidence" ? "研究旁证" : "未触发"} · {f.status === "captured" ? "已冻结" : "当时缺少观察"}
      <small>实例 {f.instanceId}{f.observationId && <>　观察 {f.observationId}</>}</small>
    </li>)}</ul>
    <h3>触发时可用的研究资料</h3>
    <dl className="trigger-dimensions">{t.dimensions.map(d => <div key={d.dimension}>
      <dt>{d.label}</dt>
      <dd>{d.status === "captured" && d.sources.length ? <ul>{d.sources.map(src =>
        <li key={(src.runId ?? src.instanceId ?? src.sourceKind) + "/" + src.evidence}>
          {src.summary}<small>{src.source}　{src.asOf}　{src.sourceKind === "framework" ?
            (src.observationId && src.observationId === t.sourceObservationId ?
              <a href={sessionsApi+"/"+encodeURIComponent(identity.sessionId)+"/runs/"+encodeURIComponent(identity.runId)+"/trigger-observation"}>查看触发时的披露</a> :
              src.instanceId && src.observationId && t.frameworks.some(f=>f.instanceId===src.instanceId && f.observationId===src.observationId) ?
                <a href={sessionsApi+"/"+encodeURIComponent(identity.sessionId)+"/runs/"+encodeURIComponent(identity.runId)+"/frameworks/"+encodeURIComponent(src.instanceId)}>查看本轮留存的披露</a> : "缺少可定位的冻结观察") :
            src.runId && <a href={taskHref(src.runId, "report") + "&" + new URLSearchParams({evidence:src.evidence})}>原始证据 {src.evidence}</a>}</small>
          {src.sourceKind === "announcement" && src.notice && <details>
            <summary>查看触发时留存的公告</summary>
            <p>行情归档 {momentText(src.notice.availableAt)} · 研究库采集 {momentText(src.notice.checkedAt)}</p>
            <p>采集版本 <code>{src.notice.dataVersion}</code></p>
            <pre>{JSON.stringify(src.notice.raw, null, 2)}</pre>
            {announcementHref(src.notice.raw.url) && <a href={announcementHref(src.notice.raw.url)} target="_blank" rel="noopener noreferrer">打开公告原文</a>}
          </details>}
        </li>)}</ul> : "当时缺少可引用资料"}</dd>
    </div>)}</dl>
  </div>;
}

export function AutomaticTriggerEvidence(identity: Identity) {
  const [open, setOpen] = useState(false);
  const url = sessionsApi + "/" + encodeURIComponent(identity.sessionId) + "/archive/" +
    encodeURIComponent(identity.runId) + "/trigger?" + new URLSearchParams({asOf: identity.asOf});
  const reading = useMonitorSnapshot<Response>(open ? url : null, false);
  return <details className="paper monitor-panel" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>自动研究触发依据</summary>
    {open && (reading.error ? <p role="alert">{reading.error} <button onClick={reading.refresh}>重试</button></p> :
      reading.data ? <TriggerFacts data={reading.data} identity={identity}/> : <p role="status">正在读取触发时的冻结证据…</p>)}
  </details>;
}

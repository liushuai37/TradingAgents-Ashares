import { lazy, Suspense, useState } from "react";
import { isCalendarDate } from "../../../src/contracts/dates";
import { sessionsApi } from "../session-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { ObservationDetail, SnapshotFacts, type StructureSummary } from "./chanlun/Observation";
import { MinuteFacts, type MinuteState } from "./MinuteResearch";
import { ArchivedPrice } from "./PriceObservation";
import { priceFrameworkId, frameworkName } from "./framework-route";
import "./frameworks.css";

export type Retained = {
  frameworkId: string;
  instanceId: string;
  stateId: string;
  symbol: string;
  asOf: string;
  t0: string;
  ruleVersion: string;
  dataVersion: string;
  samplingPeriod: string;
  summary?: StructureSummary;
  variant?: string;
  observationId?: string;
};
export type RetainedList = {
  frameworks: Retained[];
  coverage: "captured" | "unrecorded";
  evidenceAsOf: string;
};
type Identity = { stateId: string; symbol: string; asOf: string; ruleVersion: string; dataVersion: string };
const TurtleObservation = lazy(() =>
  import("./TurtleView").then((m) => ({ default: m.ReadTurtleObservation })),
);
const DragonObservation = lazy(() =>
  import("./DragonObservation").then((m) => ({ default: m.ReadDragonObservation })),
);
const SectorObservation = lazy(() =>
  import("./SectorObservation").then((m) => ({ default: m.ReadSectorObservation })),
);
function ArchivedDaily({ path, identity, framework }: { path: string; identity: Identity; framework: string }) {
  const [open, setOpen] = useState(false);
  const sector = framework === "sector-rotation";
  const Detail = sector ? SectorObservation : DragonObservation;
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{sector ? "查看本轮留存的行业轮动与相对收益" : "查看本轮留存的龙虎榜与席位"}</summary>
      {open && (
        <Suspense fallback={<p role="status">正在加载冻结观察…</p>}>
          <Detail path={path} identity={identity} />
        </Suspense>
      )}
    </details>
  );
}
function ArchivedTurtle({ path, identity }: { path: string; identity: Identity }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看本轮留存的海龟通道与事件</summary>
      {open && (
        <Suspense fallback={<p role="status">正在加载海龟视图…</p>}>
          <TurtleObservation path={path} identity={identity} />
        </Suspense>
      )}
    </details>
  );
}

function ArchivedMinute({ path, identity }: { path: string; identity: Identity }) {
  const [open, setOpen] = useState(false);
  const { data, error, refresh } = useMonitorSnapshot<MinuteState & Identity>(open ? path : null, false);
  const matches =
    data && Object.entries(identity).every(([key, value]) => data[key as keyof Identity] === value);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看本轮留存的分钟观察及来源</summary>
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={refresh}>
            重试
          </button>
        </p>
      )}
      {open && !data && !error && <p role="status">正在读取留存观察…</p>}
      {data && (matches ? <MinuteFacts state={data} /> : <p role="alert">留存记录与所选分钟证据不一致。</p>)}
    </details>
  );
}
export function RetainedEvidence({
  data,
  path,
  symbol,
  cutoff,
}: {
  data: RetainedList;
  path: string;
  symbol?: string | null;
  cutoff?: string;
}) {
  if (data.coverage !== "captured" || !data.frameworks.length)
    return <p>本轮未留存框架观察，无法核对当时的结构。</p>;
  if (!isCalendarDate(data.evidenceAsOf) || (cutoff && data.evidenceAsOf !== cutoff))
    return <p role="alert">留存清单的证据截止日与本轮不一致。</p>;
  return (
    <>
      <p>本轮证据截止日 {data.evidenceAsOf}</p>
      {data.frameworks.map((item) => {
        if (
          !item.instanceId ||
          !item.stateId ||
          !isCalendarDate(item.asOf) ||
          item.asOf > data.evidenceAsOf ||
          (symbol && item.symbol !== symbol)
        )
          return (
            <p role="alert" key={item.instanceId}>
              该观察的身份或日期与本轮不一致。
            </p>
          );
        const detail = `${path}/${encodeURIComponent(item.instanceId)}`;
        const identity = {
          symbol: item.symbol,
          stateId: item.stateId,
          ruleVersion: item.ruleVersion,
          dataVersion: item.dataVersion,
          asOf: item.asOf,
        };
        return (
          <section className="framework-details" key={item.instanceId}>
            <h4>
              {frameworkName(item.frameworkId)} · {item.symbol} ·{" "}
              {item.samplingPeriod === "disclosure" ? "披露驱动" : item.samplingPeriod}
              {item.frameworkId === "chanlun" && item.variant && ` · ${item.variant} 组`}
            </h4>
            <p>
              计算起点 {item.t0} · 观察截止 {item.asOf}
            </p>
            <details>
              <summary>留存状态与版本</summary>
              <p>
                状态编号 <code>{item.stateId}</code>
              </p>
              <p>
                规则 {item.ruleVersion} · 数据版本 <code>{item.dataVersion}</code>
              </p>
              {item.observationId && (
                <p>
                  快照摘要 <code>{item.observationId}</code>
                </p>
              )}
            </details>
            {item.frameworkId === priceFrameworkId && <ArchivedPrice path={detail} identity={identity} />}
            {item.frameworkId === "turtle" && <ArchivedTurtle path={detail} identity={identity} />}
            {(item.frameworkId === "dragon-tiger" || item.frameworkId === "sector-rotation") &&
              <ArchivedDaily path={detail} identity={identity} framework={item.frameworkId} />}
            {item.frameworkId === "chanlun" &&
              (item.samplingPeriod === "1m" ? (
                <ArchivedMinute path={detail} identity={identity} />
              ) : (
                <>
                  {item.summary && <SnapshotFacts snapshot={{ asOf: item.asOf, summary: item.summary }} />}
                  <ObservationDetail path={detail} identity={identity} />
                </>
              ))}
          </section>
        );
      })}
    </>
  );
}
export function RunFrameworkEvidence({
  sessionId,
  runId,
  symbol,
  cutoff,
  title = "本轮留存的研究框架观察",
}: {
  sessionId?: string | null;
  runId: string;
  symbol?: string | null;
  cutoff?: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const path = sessionId
    ? `${sessionsApi}/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/frameworks`
    : null;
  const view = useMonitorSnapshot<RetainedList>(open ? path : null, false);
  return (
    <details className="paper monitor-panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      {open &&
        (!path ? (
          <p>该研究没有可核对的会话关联。</p>
        ) : (
          <>
            {view.error && (
              <p role="alert">
                {view.error}{" "}
                <button type="button" onClick={view.refresh}>
                  重试
                </button>
              </p>
            )}
            {!view.error && !view.data && <p role="status">正在读取本轮留存的证据…</p>}
            {view.data && <RetainedEvidence data={view.data} path={path} symbol={symbol} cutoff={cutoff} />}
          </>
        ))}
    </details>
  );
}

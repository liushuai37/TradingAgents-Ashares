import { sessionHref, sessionSource } from "../session-data";
import type { CockpitStock } from "./cockpit-data";

const linkReasons: Record<string, string> = {
  explicit: "成交时指定",
  position: "承接原持仓",
  research: "按成交引用的研究归属",
  "matching-session": "成交时匹配唯一会话",
  "trade-import": "补录成交时建会话",
  distribution: "送转股到账时承接",
};

export function StrategySessionLink({ position, symbol, cutoff }: {
  position: CockpitStock["strategies"][number];
  symbol: string;
  cutoff?: { asOf: string; knownAt: string } | undefined;
}) {
  if (position.quantity === 0) return <>已平仓</>;
  if (!position.sessionId || !(position.openingTradeId || position.openingDistributionId) || !position.quantity) {
    return <>{position.sessionId === undefined ? "未留存归属" : "归属待核实"}</>;
  }
  const reason = position.sessionLinkReason && linkReasons[position.sessionLinkReason];
  return <>
    <a href={sessionHref({ symbol, session: position.sessionId, ...cutoff })}
       title={position.openingDistributionId ? "本持仓周期的送转股回执 " + position.openingDistributionId : "本持仓周期的开仓成交 " + position.openingTradeId}
       aria-label={position.strategy + (position.openingDistributionId ? "的送转股归属会话" : "的成交归属会话")}>
      {position.sessionSource ? sessionSource(position.sessionSource) + " · 会话" : "查看会话"}
    </a>
    {reason && <small>　{reason}</small>}
  </>;
}

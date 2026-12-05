import { riskHref, type RiskScope } from "./risk-data";

export function StrategyRiskLinks({ scope, back }: { scope: RiskScope; back: string }) {
  return (
    <nav className="monitor-links" aria-label={scope.strategy + "持仓风险"}>
      <a href={riskHref(scope, back)}>{scope.cutoff ? "查看当时的持仓风控" : "查看持仓风控"}</a>
      <a href={riskHref(scope, back, "announcements")}>持仓重大公告</a>
    </nav>
  );
}

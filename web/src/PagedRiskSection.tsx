import { useState, type ReactNode } from "react";
import { inRiskScope, riskMoment, riskPath, type RiskCutoff, type RiskData, type RiskScope, type RiskSection } from "./risk-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

export function RiskTime({ at }: { at: string }) {
  return <time dateTime={at} title={at}>{riskMoment(at)}</time>;
}

type RiskPage = Pick<RiskData, "mode" | "symbol" | "strategy" | "asOf" | "knownAt" | "nextOffset">;
type Props<T extends RiskPage> = {
  scope: RiskScope;
  resource: RiskSection;
  title: string;
  label: string;
  intro: string;
  children: (page: T) => ReactNode;
};

export function PagedRiskSection<T extends RiskPage>({ scope, resource, title, label, intro, children }: Props<T>) {
  const [page, setPage] = useState<{ offset: number; cutoff: RiskCutoff }>();
  const frozen = page ? { ...scope, cutoff: page.cutoff } : scope;
  const offset = page?.offset ?? 0;
  const read = useMonitorSnapshot<T>(riskPath(frozen, offset, resource), !frozen.cutoff);
  const data = read.data;
  if (data && !inRiskScope(data, frozen))
    return <p role="alert">{label}与所选账户、股票、策略或截止时点不符。</p>;
  const cutoff = frozen.cutoff ?? (data && { asOf: data.asOf, knownAt: data.knownAt });
  const next = data?.nextOffset;
  return (
    <section className="paper risk-panel disclosure-panel">
      <h2>{title}</h2>
      <p>{intro}</p>
      {read.error && <p role="alert">读取{label}失败。{read.error} <button type="button" onClick={read.refresh}>重新读取</button></p>}
      {!data && !read.error && <p role="status">正在核对{label}…</p>}
      {data && children(data)}
      {(offset > 0 || next != null) && cutoff && (
        <nav className="risk-actions" aria-label={label + "分页"}>
          {offset > 0 && (
            <button type="button" onClick={() => setPage({ offset: Math.max(0, offset - 20), cutoff })}>上一页</button>
          )}
          <span>第 {Math.floor(offset / 20) + 1} 页 · 截止 <RiskTime at={cutoff.knownAt} /></span>
          {next != null && <button type="button" onClick={() => setPage({ offset: next, cutoff })}>下一页</button>}
        </nav>
      )}
      {page && !scope.cutoff && <button type="button" onClick={() => setPage(undefined)}>返回最新{label}</button>}
    </section>
  );
}

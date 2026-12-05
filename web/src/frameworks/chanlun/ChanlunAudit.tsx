import { useState } from "react";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";

type AuditObject = {
  id: string;
  start?: string;
  end?: string;
  status?: string;
  confirmedAt?: string | null;
  firstSeenAt?: string | null;
  [field: string]: string | number | null | undefined;
};
type Sample = {
  kind: string;
  strict: AuditObject | null;
  library: AuditObject | null;
  differences: string[];
};
type Layer = {
  layer: string;
  label: string;
  comparison: string;
  note?: string;
  strictCount: number;
  libraryCount: number | null;
  matched: number;
  equal: number;
  changed: number;
  strictOnly: number;
  libraryOnly: number;
  samples: Sample[];
  strictStatuses?: Record<string, number>;
  libraryStatuses?: Record<string, number> | null;
  confirmationRange?: {
    strict: { first: string; last: string } | null;
    library: { first: string; last: string } | null;
  };
  firstDifference?: Sample | null;
  firstDifferenceDate?: string | null;
};
export type RuleAudit = {
  asOf: string;
  stateId: string;
  auditVersion: string;
  input: {
    bars: number;
    firstBar: string | null;
    lastBar: string | null;
    priceBasis: string;
    digest?: string;
    availability?: string;
  };
  rules: { strict: string; library: string };
  layers: Layer[];
  publishedCheck?: { matches: boolean; layers: Record<string, boolean> };
};
const labels: Record<string, string> = {
  changed: "字段不同",
  strictOnly: "仅严格规则有",
  libraryOnly: "仅库内规则有",
  equal: "一致",
};
const statuses: Record<string, string> = {
  candidate: "候选",
  forming: "形成中",
  confirmed: "已确认",
  unresolved: "待裁决",
};
const fieldNames: Record<string, string> = {
  direction: "方向",
  start: "起点",
  end: "终点",
  status: "状态",
  firstSeenAt: "首次可见",
  confirmedAt: "确认日",
  zg: "中枢上沿",
  zd: "中枢下沿",
  dd: "外围下沿",
  gg: "外围上沿",
  high: "最高",
  low: "最低",
  price: "价格",
  classification: "走势类型",
  startPrice: "起点价",
  endPrice: "终点价",
  highAt: "最高价日期",
  lowAt: "最低价日期",
  level: "级别",
};
function statusSummary(counts: Record<string, number>) {
  return (
    Object.entries(counts)
      .map(([s, c]) => `${statuses[s] ?? s} ${c}`)
      .join("、") || "无对象"
  );
}
function ObjectDetail({ title, record }: { title: string; record: AuditObject | null }) {
  return (
    <div>
      <strong>{title}</strong>
      {record ? (
        <>
          <p>
            {record.start} 至 {record.end} · {statuses[record.status ?? ""] ?? record.status ?? "未记录状态"}
          </p>
          <p>
            首次可见 {record.firstSeenAt ?? "未记录"} · 确认日 {record.confirmedAt ?? "未记录"}
          </p>
          <code>{record.id}</code>
        </>
      ) : (
        <p>无对应对象</p>
      )}
    </div>
  );
}
export function AuditResults({ audit }: { audit: RuleAudit }) {
  return (
    <div className="framework-details">
      <p>
        共同输入 {audit.input.firstBar ?? "—"} 至 {audit.input.lastBar ?? "—"} · {audit.input.bars} 根 ·{" "}
        {audit.input.priceBasis}
      </p>
      <p>
        严格规则 {audit.rules.strict} · 库内规则 {audit.rules.library}
      </p>
      {audit.input.availability && <p>{audit.input.availability}</p>}
      {audit.publishedCheck && (
        <p>
          严格规则与留存结构逐层核对 ·{" "}
          {audit.publishedCheck.matches
            ? "一致"
            : Object.entries(audit.publishedCheck.layers)
                .filter(([, ok]) => !ok)
                .map(([id]) => audit.layers.find((l) => l.layer === id)?.label ?? id)
                .join("、") + " 有差异"}
        </p>
      )}
      <details>
        <summary>校勘版本与输入摘要</summary>
        <p>{audit.auditVersion}</p>
        <code>{audit.input.digest ?? "未记录"}</code>
      </details>
      <div className="collection-table-scroll">
        <table className="collection-table framework-state-list">
          <thead>
            <tr>
              {["结构层", "严格规则", "库内规则", "一致", "字段不同", "仅严格规则", "仅库内规则"].map(
                (title) => (
                  <th scope="col" key={title}>
                    {title}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {audit.layers.map((row) => (
              <tr key={row.layer}>
                <th scope="row">{row.label}</th>
                <td>{row.strictCount}</td>
                <td>{row.libraryCount ?? "无对应层"}</td>
                {[row.equal, row.changed, row.strictOnly, row.libraryOnly].map((v, i) => (
                  <td key={["equal", "changed", "strict", "library"][i]}>
                    {row.comparison === "paired" ? v : "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {audit.layers.map((row) => (
        <details key={row.layer}>
          <summary>
            {row.label} · {row.comparison === "paired" ? "差异及对象样本" : "适用范围"}
          </summary>
          {row.note && <p>{row.note}</p>}
          {row.strictStatuses && <p>严格规则状态 · {statusSummary(row.strictStatuses)}</p>}
          {row.libraryStatuses && <p>库内规则状态 · {statusSummary(row.libraryStatuses)}</p>}
          {row.confirmationRange && (
            <p>
              确认日期范围 · 严格规则{" "}
              {row.confirmationRange.strict
                ? `${row.confirmationRange.strict.first} 至 ${row.confirmationRange.strict.last}`
                : "无确认记录"}
              {row.comparison === "paired" &&
                ` · 库内规则 ${row.confirmationRange.library ? row.confirmationRange.library.first + " 至 " + row.confirmationRange.library.last : "无确认记录"}`}
            </p>
          )}
          {row.firstDifference && (
            <details>
              <summary>本快照差异对象中最早可见于 {row.firstDifferenceDate ?? "日期未记录"}</summary>
              <p>
                {labels[row.firstDifference.kind] ?? row.firstDifference.kind}
                {row.firstDifference.differences.length > 0 &&
                  " · " + row.firstDifference.differences.map((f) => fieldNames[f] ?? f).join("、")}
              </p>
              <div className="framework-pair">
                <ObjectDetail title="严格规则" record={row.firstDifference.strict} />
                <ObjectDetail title="库内规则" record={row.firstDifference.library} />
              </div>
            </details>
          )}
          {row.samples.map((s, i) => (
            <article className="framework-sample" key={s.kind + (s.strict?.id ?? s.library?.id ?? i)}>
              <h4>{labels[s.kind] ?? s.kind}</h4>
              <div className="framework-pair">
                <ObjectDetail title="严格规则" record={s.strict} />
                <ObjectDetail title="库内规则" record={s.library} />
              </div>
              {s.kind === "changed" && (
                <ul>
                  {s.differences.map((f) => (
                    <li key={f}>
                      {fieldNames[f] ?? f} · 严格规则 {s.strict?.[f] ?? "—"} · 库内规则{" "}
                      {s.library?.[f] ?? "—"}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
        </details>
      ))}
    </div>
  );
}
export function ChanlunAudit({ path, stateId, asOf }: { path: string; stateId: string; asOf: string }) {
  const [started, setStarted] = useState(false);
  const view = useMonitorSnapshot<RuleAudit>(started ? path : null, false);
  return (
    <section className="framework-details" aria-label="缠论规则校勘">
      <h4>缠论规则校勘</h4>
      <button
        className="plain-button"
        type="button"
        disabled={view.loading}
        onClick={() => (started ? view.refresh() : setStarted(true))}
      >
        {view.loading ? "正在校勘…" : started ? "重新校勘" : "校勘该观察日"}
      </button>
      {view.error && <p role="alert">{view.error}</p>}
      {view.data &&
        (view.data.stateId === stateId && view.data.asOf === asOf ? (
          <AuditResults audit={view.data} />
        ) : (
          <p role="alert">校勘结果与所选观察不一致。</p>
        ))}
    </section>
  );
}

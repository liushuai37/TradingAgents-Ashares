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
  matchedBy?: string[];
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
  libraryVersions?: string[];
  t0?: string;
  samplingPeriod?: string;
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
  observedAt: "观察日",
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
const classifications: Record<string, string> = {
  up: "上涨",
  down: "下跌",
  range: "盘整",
  undetermined: "待定",
};
function fieldValue(key: string, value: AuditObject[string]) {
  if (value == null) return "—";
  if (key === "level") return `L${value}`;
  if (key === "classification") return classifications[value] ?? value;
  if (key === "direction")
    return ({ up: "向上", down: "向下", top: "顶", bottom: "底" } as Record<string, string>)[value] ?? value;
  if (key === "status") return statuses[value] ?? value;
  return value;
}
function statusSummary(counts: Record<string, number>) {
  return (
    Object.entries(counts)
      .map(([s, c]) => `${statuses[s] ?? s} ${c}`)
      .join("、") || "无对象"
  );
}
function ObjectDetail({
  title,
  record,
  full,
}: {
  title: string;
  record: AuditObject | null;
  full?: boolean;
}) {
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
          {full && (
            <dl className="framework-facts">
              {Object.entries(record)
                .filter(
                  ([key, value]) =>
                    !["id", "start", "end", "status", "firstSeenAt", "confirmedAt"].includes(key) &&
                    value != null,
                )
                .map(([key, value]) => (
                  <div key={key}>
                    <dt>{fieldNames[key] ?? key}</dt>
                    <dd>{fieldValue(key, value)}</dd>
                  </div>
                ))}
            </dl>
          )}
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
      {audit.t0 && (
        <p>
          计算起点 T0 {audit.t0} · 观察日 T1 {audit.asOf} · 采样 {audit.samplingPeriod ?? "—"}
        </p>
      )}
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
                      {fieldNames[f] ?? f} · 严格规则 {fieldValue(f, s.strict?.[f])} · 库内规则{" "}
                      {fieldValue(f, s.library?.[f])}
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

type ObjectQuery = { layer: string; kind: string; from: string; to: string; offset: number };
type ObjectPage = {
  stateId: string;
  asOf: string;
  input: { digest: string };
  auditVersion: string;
  rules: RuleAudit["rules"];
  layer: string;
  kind: string | null;
  from: string | null;
  to: string | null;
  comparison: string;
  offset: number;
  nextOffset: number | null;
  total: number;
  items: Sample[];
};
const pageSize = 10;

export function AuditPageRows({ page }: { page: ObjectPage }) {
  return (
    <>
      <p role="status">
        {page.total
          ? `共 ${page.total} 个对象，当前第 ${page.offset + 1} 至 ${page.offset + page.items.length} 个`
          : "该展示范围内没有符合条件的对象。"}
      </p>
      {page.items.map((sample) => (
        <details key={JSON.stringify([sample.strict?.id, sample.library?.id])}>
          <summary>
            {(sample.strict ?? sample.library)?.start} 至 {(sample.strict ?? sample.library)?.end} ·{" "}
            {page.comparison === "strict-only" ? "笔级观察" : labels[sample.kind]}
          </summary>
          {!!sample.matchedBy?.length && (
            <p>匹配依据 · {sample.matchedBy.map((key) => fieldNames[key] ?? key).join("、")}</p>
          )}
          {!!sample.differences.length && (
            <p>差异字段 · {sample.differences.map((key) => fieldNames[key] ?? key).join("、")}</p>
          )}
          <div className="framework-pair">
            <ObjectDetail title="严格规则" record={sample.strict} full />
            {page.comparison === "paired" && <ObjectDetail title="库内规则" record={sample.library} full />}
          </div>
        </details>
      ))}
    </>
  );
}

function AuditObjectBrowser({ path, audit }: { path: string; audit: RuleAudit }) {
  const [draft, setDraft] = useState<ObjectQuery>({
    layer: "strokeCenters",
    kind: "",
    from: "",
    to: "",
    offset: 0,
  });
  const [query, setQuery] = useState<ObjectQuery>();
  const params = new URLSearchParams({
    asOf: audit.asOf,
    libraryVersion: audit.rules.library,
    limit: String(pageSize),
  });
  if (query)
    for (const [key, value] of Object.entries(query)) if (value !== "") params.set(key, String(value));
  const view = useMonitorSnapshot<ObjectPage>(
    query ? `${path.split("?")[0]}/objects?${params}` : null,
    false,
  );
  const page = view.data;
  const verified =
    page &&
    query &&
    page.stateId === audit.stateId &&
    page.asOf === audit.asOf &&
    page.auditVersion === audit.auditVersion &&
    page.input.digest === audit.input.digest &&
    page.rules.library === audit.rules.library &&
    page.rules.strict === audit.rules.strict &&
    page.layer === query.layer &&
    page.kind === (query.kind || null) &&
    page.from === (query.from || null) &&
    page.to === (query.to || null) &&
    page.offset === query.offset;
  const paired = audit.layers.find((row) => row.layer === draft.layer)?.comparison === "paired";
  return (
    <section className="framework-details" aria-label="逐对象校勘">
      <h4>逐对象校勘</h4>
      <form
        className="framework-filter"
        onSubmit={(event) => {
          event.preventDefault();
          setQuery({ ...draft, offset: 0 });
        }}
      >
        <label>
          结构层{" "}
          <select
            value={draft.layer}
            onChange={(event) => setDraft({ ...draft, layer: event.target.value, kind: "" })}
          >
            {audit.layers.map((row) => (
              <option key={row.layer} value={row.layer}>
                {row.label}
              </option>
            ))}
          </select>
        </label>
        {paired && (
          <label>
            校勘结果{" "}
            <select value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value })}>
              <option value="">全部</option>
              {Object.entries(labels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          展示开始{" "}
          <input
            type="date"
            value={draft.from}
            max={draft.to || audit.asOf}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
          />
        </label>
        <label>
          展示截止{" "}
          <input
            type="date"
            value={draft.to}
            min={draft.from || undefined}
            max={audit.asOf}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
        </label>
        <button type="submit">查询对象</button>
      </form>
      {query && (
        <p>
          {audit.layers.find((row) => row.layer === query.layer)?.label} ·{" "}
          {query.kind ? labels[query.kind] : "全部"} · 与 {query.from || audit.input.firstBar} 至{" "}
          {query.to || audit.asOf} 相交的结构
        </p>
      )}
      {view.loading && <p role="status">正在读取校勘对象…</p>}
      {view.error && (
        <p role="alert">
          {view.error}{" "}
          <button type="button" onClick={view.refresh}>
            重试
          </button>
        </p>
      )}
      {verified && (
        <>
          <AuditPageRows page={page} />
          {(page.offset > 0 || page.nextOffset !== null) && (
            <nav aria-label="校勘对象分页">
              <button
                type="button"
                disabled={!page.offset}
                onClick={() => setQuery({ ...query, offset: Math.max(0, page.offset - pageSize) })}
              >
                上一页
              </button>
              <button
                type="button"
                disabled={page.nextOffset === null}
                onClick={() => {
                  if (page.nextOffset !== null) setQuery({ ...query, offset: page.nextOffset });
                }}
              >
                下一页
              </button>
            </nav>
          )}
        </>
      )}
      {page && !verified && <p role="alert">返回的对象与当前校勘条件或冻结输入不一致，请重新校勘。</p>}
    </section>
  );
}

export function ChanlunAudit({ path, stateId, asOf }: { path: string; stateId: string; asOf: string }) {
  const [started, setStarted] = useState(false);
  const [libraryVersion, setLibraryVersion] = useState("");
  const view = useMonitorSnapshot<RuleAudit>(
    started ? path + (libraryVersion ? "&libraryVersion=" + encodeURIComponent(libraryVersion) : "") : null,
    false,
  );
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
        (view.data.stateId === stateId &&
        view.data.asOf === asOf &&
        (!libraryVersion || view.data.rules.library === libraryVersion) ? (
          <>
            {view.data.libraryVersions && view.data.libraryVersions.length > 1 && (
              <label>
                对照的资料库版本{" "}
                <select
                  value={view.data.rules.library}
                  onChange={(event) => setLibraryVersion(event.target.value)}
                >
                  {view.data.libraryVersions.map((version) => (
                    <option key={version}>{version}</option>
                  ))}
                </select>
              </label>
            )}
            <AuditResults audit={view.data} />
            <AuditObjectBrowser
              key={[view.data.stateId, view.data.asOf, view.data.rules.library, view.data.auditVersion].join(
                "/",
              )}
              path={path}
              audit={view.data}
            />
          </>
        ) : (
          <p role="alert">校勘结果与所选观察不一致。</p>
        ))}
    </section>
  );
}

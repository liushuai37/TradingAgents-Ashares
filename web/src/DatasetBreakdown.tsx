import { useId, useState } from "react";
import type { Cell, DatasetResult } from "../../src/data/ashares/datasets";
import { fieldLabel } from "./dataset-display";
import { TradingCalendar } from "./TradingCalendar";

type Row = Record<string, Cell>;
const numeric = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 21 });
const financialMeasures: Record<string, string[]> = {
  income: ["total_revenue", "n_income_attr_p", "basic_eps"],
  balancesheet: ["total_assets", "total_liab", "total_hldr_eqy_exc_min_int"],
  cashflow: ["n_cashflow_act", "n_cashflow_inv_act", "n_cash_flows_fnc_act"],
  fina_indicator: ["roe", "eps", "debt_to_assets"],
  forecast: ["type", "p_change_min", "p_change_max"],
  express: ["revenue", "n_income", "diluted_eps"],
  fina_audit: ["audit_result", "audit_agency", "audit_fees"],
};

function dateText(value: Cell | undefined) {
  return String(value ?? "缺失").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
}

function financialRelease(row: Row) {
  const date = dateText(row.f_ann_date ?? row.ann_date);
  const type = row.report_type ? ` · 类型 ${row.report_type}` : "";
  return `报告期至 ${dateText(row.end_date)} · 披露 ${date}${type}`;
}

function Disclosures({ dataset, rows }: { dataset: string; rows: Row[] }) {
  const [index, setIndex] = useState(0);
  const id = useId();
  const row = rows[index] ?? rows[0];
  return (
    <section className="dataset-reading">
      <h3>按披露记录查看</h3>
      <label htmlFor={id}>报告期与披露日期</label>
      <select id={id} value={rows[index] ? index : 0} onChange={(e) => setIndex(Number(e.target.value))}>
        {rows.map((r, i) => (
          <option key={JSON.stringify([i, r])} value={i}>
            {financialRelease(r)}
          </option>
        ))}
      </select>
      <dl className="dataset-measures">
        {financialMeasures[dataset].map((key) => (
          <div key={key}>
            <dt>{fieldLabel(dataset, key)}</dt>
            <dd>{typeof row[key] === "number" ? numeric.format(row[key]) : (row[key] ?? "缺失")}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Holdings({ dataset, rows }: { dataset: string; rows: Row[] }) {
  const isIndex = dataset === "index_weight";
  const metric = isIndex ? "weight" : dataset === "top10_floatholders" ? "hold_float_ratio" : "hold_ratio";
  const name = isIndex ? "con_code" : "holder_name";
  const snapshots = new Map<string, Row[]>();
  for (const row of rows) {
    const key = isIndex
      ? dateText(row.trade_date)
      : `${dateText(row.end_date)} · 公告 ${dateText(row.ann_date)}`;
    const existing = snapshots.get(key);
    if (existing) existing.push(row);
    else snapshots.set(key, [row]);
  }
  const [picked, setPicked] = useState("");
  const id = useId();
  const active = snapshots.has(picked) ? picked : (snapshots.keys().next().value ?? "");
  const values = (snapshots.get(active) ?? [])
    .flatMap((row) => {
      const value = row[metric];
      return row[name] && typeof value === "number" && value >= 0 ? [{ name: String(row[name]), value }] : [];
    })
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
  const ceiling = values[0]?.value ?? 0;
  return (
    <section className="dataset-reading">
      <h3>{isIndex ? "成分股权重" : "股东持股比例"}</h3>
      <label htmlFor={id}>{isIndex ? "权重日期" : "统计期与公告日期"}</label>
      <select id={id} value={active} onChange={(e) => setPicked(e.target.value)}>
        {Array.from(snapshots.keys(), (key) => (
          <option key={key}>{key}</option>
        ))}
      </select>
      {values.length ? (
        <>
          <p className="dataset-scale">
            本次返回记录中占比最高的 {values.length} 项 · {fieldLabel(dataset, metric)} · 刻度 0–{ceiling}%
          </p>
          <ol className="dataset-ranking">
            {values.map(({ name, value }, i) => (
              <li key={JSON.stringify([name, i])}>
                <span>{name}</span>
                <span aria-hidden="true" className="dataset-bar-track">
                  <i style={{ width: `${ceiling ? (100 * value) / ceiling : 0}%` }} />
                </span>
                <b>{value}%</b>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p>这一期缺少可比较的持股比例。</p>
      )}
    </section>
  );
}

function Publications({ dataset, rows }: { dataset: string; rows: Row[] }) {
  const report = dataset === "report_rc";
  const publications = new Map<string, { title: string; day: string; org: string; quarters: Set<string> }>();
  for (const row of rows) {
    const title = String((report ? row.report_title : row.title) ?? "");
    if (!title) continue;
    const day = dateText(report ? row.report_date : row.ann_date);
    const org = String(row.org_name ?? "");
    const key = JSON.stringify([title, day, org]);
    const item = publications.get(key) ?? { title, day, org, quarters: new Set<string>() };
    if (row.quarter) item.quarters.add(String(row.quarter));
    publications.set(key, item);
  }
  if (!publications.size) return null;
  return (
    <section className="dataset-reading">
      <h3>{report ? "研报标题" : "公告标题"}</h3>
      <ul className="dataset-publications">
        {Array.from(publications)
          .slice(0, 5)
          .map(([key, item]) => (
            <li key={key}>
              <strong>{item.title}</strong>
              <small>{[item.day, item.org, ...item.quarters].filter(Boolean).join(" · ")}</small>
            </li>
          ))}
      </ul>
      {publications.size > 5 && <p className="dataset-scale">其余标题见完整明细。</p>}
    </section>
  );
}

export function DatasetBreakdown({ result }: { result: DatasetResult }) {
  const { dataset } = result;
  if (!result.rows.length) return null;
  if (dataset === "trade_cal") return <TradingCalendar result={result} />;
  const rows: Row[] = result.rows.map((row) =>
    Object.fromEntries(result.fields.map((field, i) => [field, row[i] ?? null])),
  );
  if (Object.hasOwn(financialMeasures, dataset)) return <Disclosures dataset={dataset} rows={rows} />;
  if (["index_weight", "top10_holders", "top10_floatholders"].includes(dataset))
    return <Holdings dataset={dataset} rows={rows} />;
  if (dataset === "anns_d" || dataset === "report_rc") return <Publications dataset={dataset} rows={rows} />;
  return null;
}

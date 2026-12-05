import { useId, useMemo, useState } from "react";
import { isCalendarDate } from "../../../src/contracts/dates";
import { Heatmap } from "../RotationView";
import { TrendLines } from "../ReturnChart";
import { momentText } from "../cockpit/cockpit-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { ArchiveRevisions } from "./ArchiveRevisions";
import type { DailyObservationProps } from "./DailyArchiveView";
import type { PriceIdentity } from "./PriceObservation";
import type { TrendSeries } from "../return-line";

type Quote = number | null;
type Sector = { code: string; name: string };
const coverageLabels = {
  complete: "行业涨跌幅齐全",
  partial: "行业涨跌幅有缺口，完整排名未知",
  membership_missing: "当日行业归属缺失",
  membership_ambiguous: "当日行业归属不唯一",
};
type Row = {
  date: string;
  pct: Quote[];
  close: Quote[];
  amount: Quote[];
  top: number[];
  rankedCount: number;
  rank: number | null;
  industryCodes: string[];
  industryCode: string | null;
  industryName: string | null;
  industryPct: Quote;
  industryClose: Quote;
  benchmarkClose: Quote;
  benchmarkPct: Quote;
  relativePp: Quote;
  coverage: keyof typeof coverageLabels;
  inTopFive: boolean | null;
};
export type SectorSnapshot = PriceIdentity & {
  frameworkId: string;
  samplingPeriod: string;
  source?: string;
  availableAt: string;
  sourceRetrievedAt: string;
  snapshot: { sectors: Sector[]; rows: Row[]; sourceRef: unknown; benchmark: string };
};
const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const amount = (v: Quote | undefined, unit = "") => (v == null ? "—" : fmt.format(v) + unit);
const isQuote = (x: unknown) => x === null || (typeof x === "number" && Number.isFinite(x));
export function matchingSector(value: SectorSnapshot, identity: PriceIdentity) {
  const data = value.snapshot;
  if (
    value.frameworkId !== "sector-rotation" ||
    value.samplingPeriod !== "1d" ||
    Object.entries(identity).some(([k, v]) => value[k as keyof PriceIdentity] !== v) ||
    !Array.isArray(data?.rows) ||
    data.rows.at(-1)?.date !== value.asOf ||
    !Array.isArray(data.sectors) ||
    !data.sectors.length ||
    data.benchmark !== "000300.SH"
  )
    return false;
  const ids = new Set(data.sectors.map((s) => s.code));
  return (
    ids.size === data.sectors.length &&
    data.rows.every(
      (row, i) =>
        isCalendarDate(row.date) &&
        (!i || data.rows[i - 1]!.date < row.date) &&
        Object.hasOwn(coverageLabels, row.coverage) &&
        Array.isArray(row.industryCodes) &&
        (row.industryCode === null || ids.has(row.industryCode)) &&
        [row.pct, row.close, row.amount].every(
          (arr) => Array.isArray(arr) && arr.length === ids.size && arr.every(isQuote),
        ) &&
        Array.isArray(row.top) &&
        row.top.every((j) => Number.isInteger(j) && j >= 0 && j < ids.size),
    )
  );
}

function SectorTrend({ rows, sector, index }: { rows: Row[]; sector: Sector; index: number }) {
  const base = rows.findIndex((r) => (r.close[index] ?? 0) > 0 && (r.benchmarkClose ?? 0) > 0);
  const series = useMemo<TrendSeries[]>(() => {
    if (base < 0) return [];
    const changes = (read: (r: Row) => Quote | undefined) => {
      const start = read(rows[base]!)!;
      return rows.map((r, i) => {
        const v = read(r);
        return v == null || i < base ? null : (v / start - 1) * 100;
      });
    };
    return [
      { label: sector.name, values: changes((r) => r.close[index]), color: "#386d51" },
      { label: "沪深300", values: changes((r) => r.benchmarkClose), color: "#875b36", stroke: "dashed" },
    ];
  }, [rows, sector, index, base]);
  const dates = useMemo(() => rows.map((r) => r.date), [rows]);
  if (base < 0) return <p>此区间缺少行业与沪深300的共同有效收盘日。</p>;
  return (
    <figure>
      <figcaption>
        {sector.name}与沪深300累计涨跌幅 <small>共同基日 {rows[base]!.date} = 0%</small>
      </figcaption>
      <TrendLines dates={dates} series={series} label={sector.name + "与沪深300累计涨跌幅"} percentage />
      <p className="rotation-key">实线 · {sector.name}　虚线 · 沪深300</p>
      <details className="rotation-details">
        <summary>曲线数值与收盘点位</summary>
        <div className="dq-table-scroll">
          <table>
            <caption>
              {sector.name}（{sector.code}）与沪深300
            </caption>
            <thead>
              <tr>
                <th>交易日</th>
                <th>行业收盘</th>
                <th>沪深300收盘</th>
                <th>行业累计</th>
                <th>沪深300累计</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.date}>
                  <th scope="row">{r.date}</th>
                  <td>{amount(r.close[index])}</td>
                  <td>{amount(r.benchmarkClose)}</td>
                  <td>{amount(series[0]!.values[i], "%")}</td>
                  <td>{amount(series[1]!.values[i], "%")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

export function SectorFacts({ value }: { value: SectorSnapshot }) {
  const { sectors, rows, sourceRef } = value.snapshot;
  const latest = rows.at(-1)!;
  const [selected, select] = useState(latest.industryCode ?? "");
  const [day, selectDay] = useState(latest.date);
  const [showRaw, setRaw] = useState(false);
  const dayIndex = rows.findIndex((r) => r.date === day);
  const detail = rows[dayIndex] ?? latest;
  const index = sectors.findIndex((v) => v.code === selected);
  const heatmap = useMemo(() => ({ sectors, days: rows }), [rows, sectors]);
  const tableId = useId();
  return (
    <section className="rotation-view sector-observation">
      <header>
        <div>
          <h3>
            {value.symbol} · {latest.industryName ?? coverageLabels[latest.coverage]}
          </h3>
          <p>
            {value.asOf} · 申万一级行业{latest.industryCode && " · " + latest.industryCode}
          </p>
        </div>
      </header>
      <dl className="rotation-metrics">
        <div>
          <dt>所属行业日涨跌</dt>
          <dd>{amount(latest.industryPct, "%")}</dd>
        </div>
        <div>
          <dt>沪深300日涨跌</dt>
          <dd>{amount(latest.benchmarkPct, "%")}</dd>
        </div>
        <div>
          <dt>行业相对沪深300</dt>
          <dd>
            {amount(latest.relativePp)} <small>个百分点</small>
          </dd>
        </div>
        <div>
          <dt>行业涨跌幅排名</dt>
          <dd>{latest.rank == null ? "—" : latest.rank + " / " + sectors.length}</dd>
        </div>
      </dl>
      <p>
        {coverageLabels[latest.coverage]} · 当日有涨跌幅的行业 {latest.rankedCount}/{sectors.length}
        {latest.benchmarkPct === null && " · 缺少当日或上一开市日的基准收盘，日相对收益未知"}
        {latest.coverage === "membership_ambiguous" && " · 候选行业 " + latest.industryCodes.join("、")}
      </p>
      <details className="rotation-details">
        <summary>逐日行业归属与相对表现</summary>
        <div className="dq-table-scroll">
          <table>
            <caption>{value.symbol} 各交易日有效的行业与基准</caption>
            <thead>
              <tr>
                {["交易日", "当日所属行业", "行业排名", "行业日涨跌", "沪深300日涨跌", "相差（百分点）"].map(
                  (label) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.date}>
                  <th scope="row">{r.date}</th>
                  <td>
                    {r.industryName ?? coverageLabels[r.coverage]}
                    <small>{r.industryCodes.join("、")}</small>
                  </td>
                  <td>{amount(r.rank)}</td>
                  <td>{amount(r.industryPct, "%")}</td>
                  <td>{amount(r.benchmarkPct, "%")}</td>
                  <td>{amount(r.relativePp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <label>
        走势对比行业　
        <select value={selected} onChange={(e) => select(e.target.value)}>
          {!latest.industryCode && <option value="">选择行业</option>}
          {sectors.map((s) => (
            <option key={s.code} value={s.code}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {index >= 0 && <SectorTrend rows={rows} sector={sectors[index]!} index={index} />}
      <label>
        热力图观察日　
        <select value={detail.date} onChange={(e) => selectDay(e.target.value)}>
          {rows.map((r) => (
            <option key={r.date}>{r.date}</option>
          ))}
        </select>
      </label>
      <Heatmap result={heatmap} end={dayIndex < 0 ? rows.length - 1 : dayIndex} />
      <p>
        {detail.date}　前五行业　{detail.top.map((i) => sectors[i]!.name).join("、") || "排名未确定"}
      </p>
      <details className="rotation-details">
        <summary>所选日行业行情明细</summary>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the named table region scrolls with the keyboard. */}
        <section className="dq-table-scroll" aria-labelledby={tableId} tabIndex={0}>
          <table>
            <caption id={tableId}>{detail.date} 申万一级行业行情</caption>
            <thead>
              <tr>
                <th>行业</th>
                <th>涨跌幅</th>
                <th>收盘点位</th>
                <th>成交额（万元）</th>
              </tr>
            </thead>
            <tbody>
              {sectors.map((s, i) => (
                <tr key={s.code}>
                  <th scope="row">
                    {s.name}
                    <small>{s.code}</small>
                  </th>
                  <td>{amount(detail.pct[i], "%")}</td>
                  <td>{amount(detail.close[i])}</td>
                  <td>{amount(detail.amount[i])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </details>
      <details onToggle={(e) => setRaw(e.currentTarget.open)}>
        <summary>行业归属与行情来源</summary>
        {showRaw && (
          <>
            <p>
              {value.source} · 来源取得 {momentText(value.sourceRetrievedAt)} · 研究可见{" "}
              {momentText(value.availableAt)}
            </p>
            <p>
              规则 {value.ruleVersion} · 数据版本 <code>{value.dataVersion}</code>
            </p>
            <pre>{JSON.stringify(sourceRef, null, 2)}</pre>
          </>
        )}
      </details>
    </section>
  );
}
export function ReadSectorObservation({ path, identity, statePath }: DailyObservationProps) {
  const read = useMonitorSnapshot<SectorSnapshot>(path, false);
  if (read.error)
    return (
      <p role="alert">
        {read.error}{" "}
        <button type="button" onClick={read.refresh}>
          重试
        </button>
      </p>
    );
  if (!read.data) return <p role="status">正在读取行业行情与归属…</p>;
  if (!matchingSector(read.data, identity)) return <p role="alert">轮动观察与所选股票、版本或日期不一致。</p>;
  return (
    <>
      <SectorFacts key={path} value={read.data} />
      {statePath && (
        <ArchiveRevisions key={path + "-events"} statePath={statePath} identity={identity} sector />
      )}
    </>
  );
}

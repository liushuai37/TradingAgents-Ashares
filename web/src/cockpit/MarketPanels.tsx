import { useState } from "react";
import {
  type IndexQuote,
  type MarketOverview,
  type Venue,
  momentText,
  numberText,
  pct,
  priceDirection,
  venueNames,
} from "./cockpit-data";

type PlotPoint = { time: string; value: number | null; previous?: number | null };
function minuteSlot(time: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const value = Number(match[1]) * 60 + Number(match[2]);
  if (value >= 570 && value <= 690) return value - 570;
  if (value >= 780 && value <= 900) return value - 660;
  return null;
}

// Separate disjoint published observations. A missing trading minute must not become a quoted price.
export function seriesPath(points: PlotPoint[], field: "value" | "previous", low: number, high: number) {
  let last: number | null = null;
  return points
    .map((p) => {
      const slot = minuteSlot(p.time);
      const v = p[field];
      if (v == null || !Number.isFinite(v) || slot === null) {
        last = null;
        return "";
      }
      const y = high > low ? 43 - (38 * (v - low)) / (high - low) : 23;
      const start = last === null || slot - last !== 1;
      last = slot;
      return (start ? "M" : "L") + slot + " " + y.toFixed(2) + (start ? "h0.1" : "");
    })
    .join(" ");
}

function MinutePlot({ points, label }: { points: PlotPoint[]; label: string }) {
  const values = points
    .flatMap((p) => [p.value, p.previous])
    .filter((v): v is number => v != null && Number.isFinite(v));
  if (!values.length) return <span className="cp-no-plot">暂无分时数据</span>;
  const min = Math.min(...values),
    max = Math.max(...values);
  return (
    <svg className="cp-plot" viewBox="0 0 240 48" role="img" aria-label={label} preserveAspectRatio="none">
      <title>{label}</title>
      <path d="M0 44H240" stroke="var(--line)" fill="none" />
      <path d={seriesPath(points, "previous", min, max)} className="cp-previous" />
      <path d={seriesPath(points, "value", min, max)} className="cp-current" />
    </svg>
  );
}

function IndexCard({ item }: { item: IndexQuote }) {
  return (
    <article className="cp-index">
      <header>
        <strong>{item.name}</strong>
        <small>{item.symbol}</small>
      </header>
      <div className="cp-reading">
        <span>{numberText(item.close)}</span>{" "}
        <b className={priceDirection(item.changePct)}>{pct(item.changePct, true)}</b>
      </div>
      <MinutePlot
        points={item.points.map((p) => ({ time: p.time, value: p.close }))}
        label={item.name + "分时走势"}
      />
      <small>{item.asOf ? momentText(item.asOf) : "暂无点位记录"}</small>
    </article>
  );
}
function BreadthRow({ v }: { v: Venue }) {
  const dirs = [v.up, v.flat, v.down];
  const total = dirs.every((n) => n != null) ? (v.up ?? 0) + (v.down ?? 0) + (v.flat ?? 0) : 0;
  return (
    <tr>
      <th scope="row">
        {venueNames[v.venue]}
        {v.calendarStatus && (
          <small>
            {{ open: "交易日", closed: "休市", unknown: "日历待核" }[v.calendarStatus] ?? v.calendarStatus}
          </small>
        )}
      </th>
      {dirs.map((n, i) => (
        <td key={["up", "flat", "down"][i]}>
          {numberText(n)}
          {total > 0 && n != null && <small>{pct((100 * n) / total)}</small>}
        </td>
      ))}
      <td>
        {numberText(v.upLimit)} / {numberText(v.downLimit)}
      </td>
      <td>{numberText(v.suspended)}</td>
      <td>
        {numberText(v.missing)} / {numberText(v.unknownDirection)}
      </td>
      <td>
        {numberText(v.quoted)} / {numberText(v.listed)}
        <small>{pct(v.coveragePct)}</small>
      </td>
    </tr>
  );
}
function ScaleValue({ value, scale }: { value: number | null; scale: number }) {
  return <>{numberText(value == null ? null : value / scale)}</>;
}
function TurnoverRow({ venue: v }: { venue: Venue }) {
  const intraday = v.basis === "minute";
  const complete = v.basis === "daily" && v.closeCoverage === "complete";
  const scope = complete ? v.venue === "ALL" ? "全市场收盘合计" : "该市场收盘合计" :
    intraday ? "盘中已报价样本" : v.basis === "unpublished" ? "暂无已发布量能" : "已报价样本";
  const coverage = { complete: "收盘覆盖完整", partial: "收盘覆盖部分股票", unverified: "收盘覆盖待核实" };
  const comparison = intraday ? "同分钟样本" :
    v.previousComparable === true ? "两日收盘可比" : v.previousComparable === false ? "两日收盘不可比" : "收盘可比性待核实";
  return (
    <tr>
      <th scope="row">{venueNames[v.venue]}<small>{scope}</small></th>
      <td>{numberText(v.quoted)} / {numberText(v.listed)}
        <small>{coverage[v.closeCoverage ?? "unverified"]}</small>
      </td>
      <td>{v.closeAvailableAt ? <time dateTime={v.closeAvailableAt}>{momentText(v.closeAvailableAt)}</time> : "未留存"}</td>
      <td><ScaleValue value={v.amountYuan} scale={1e8} /></td>
      <td><ScaleValue value={v.volumeHands} scale={1e4} /></td>
      <td>{v.previousDate ?? "—"}<small>{comparison}</small>
        {v.basis === "daily" && v.previousDate && v.previousDateSource === "consecutive_traded_dates" &&
          <small className="cp-comparison-reason">连续两个自然日均有收盘成交</small>}
        {v.basis === "daily" && v.previousDate && v.previousDateSource === "mixed" &&
          <small className="cp-comparison-reason">部分市场取交易日历，其余按连续两日收盘成交核实</small>}
        {v.previousQuoted != null && <small>上日已报价 {numberText(v.previousQuoted)} 只</small>}
        {!intraday && v.comparisonReason && <small className="cp-comparison-reason">{v.comparisonReason}</small>}
      </td>
      <td><ScaleValue value={v.previousAmountYuan} scale={1e8} /></td>
      <td><ScaleValue value={v.previousVolumeHands} scale={1e4} /></td>
    </tr>
  );
}
function Turnover({ venues }: { venues: Venue[] }) {
  const [selected, setSelected] = useState<Venue["venue"]>("ALL");
  const [metric, setMetric] = useState<"amountYuan" | "volumeHands">("amountYuan");
  const item = venues.find((v) => v.venue === selected);
  const scale = metric === "amountYuan" ? 100_000_000 : 10_000;
  const unit = metric === "amountYuan" ? "亿元" : "万手";
  return (
    <section className="paper monitor-panel cp-panel">
      <h2>市场量能</h2>
      <div className="cp-table-wrap" tabIndex={0} aria-label="沪深北成交额及成交量">
        <table className="cp-table">
          <thead>
            <tr>
              <th>市场</th>
              <th>已报价 / 范围（只）</th>
              <th>日线回执可知时间（上海）</th>
              <th>当日成交额（亿元）</th>
              <th>当日成交量（万手）</th>
              <th>对照日及口径</th>
              <th>上日成交额（亿元）</th>
              <th>上日成交量（万手）</th>
            </tr>
          </thead>
          <tbody>
            {venues.map(v => <TurnoverRow key={v.venue} venue={v} />)}
          </tbody>
        </table>
      </div>
      <div className="cp-chart-picker">
        <h3>盘中累计曲线</h3>
        <label>
          市场{" "}
          <select value={selected} onChange={(e) => setSelected(e.target.value as Venue["venue"])}>
            {venues.map((v) => (
              <option key={v.venue} value={v.venue}>
                {venueNames[v.venue]}
              </option>
            ))}
          </select>
        </label>
        <label>
          指标{" "}
          <select value={metric} onChange={(e) => setMetric(e.target.value as typeof metric)}>
            <option value="amountYuan">成交额</option>
            <option value="volumeHands">成交量</option>
          </select>
        </label>
      </div>
      {item?.points.length ? (
        <>
          <div className="cp-large-plot">
            <MinutePlot
              points={item.points.map((p) => ({
                time: p.time,
                value: p[metric],
                previous: metric === "amountYuan" ? p.previousAmountYuan : p.previousVolumeHands,
              }))}
              label={venueNames[item.venue] + "盘中累计曲线"}
            />
          </div>
          <div className="cp-chart-axis">
            <span>09:30</span>
            <span>11:30 / 13:00</span>
            <span>15:00</span>
          </div>
          <p className="cp-caption">实线累计观察日已发布的样本成交。虚线显示上一交易日相同时段的已观察成交；开盘至该分钟缺少市场时段时，暂停同期比较。</p>
          <details>
            <summary>查看逐分钟数值</summary>
            <div className="cp-table-wrap cp-data-scroll">
              <table className="cp-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>当日（{unit}）</th>
                    <th>上日（{unit}）</th>
                    <th>已观察股票</th>
                    <th>缺失市场分钟</th>
                  </tr>
                </thead>
                <tbody>
                  {item.points.map((p) => (
                    <tr key={p.time}>
                      <th scope="row">{p.time}</th>
                      <td>
                        <ScaleValue value={p[metric]} scale={scale} />
                      </td>
                      <td>
                        <ScaleValue
                          value={metric === "amountYuan" ? p.previousAmountYuan : p.previousVolumeHands}
                          scale={scale}
                        />
                      </td>
                      <td>{numberText(p.observed)}</td>
                      <td>{numberText(p.missingVenueSlots)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      ) : (
        <p className="cp-empty">此市场和交易日暂无分钟量能记录。</p>
      )}
    </section>
  );
}
export function MarketPanels({ data }: { data: MarketOverview }) {
  return (
    <>
      <section className="paper monitor-panel cp-panel">
        <div className="cp-head">
          <h2>大盘指数</h2>
          <small>观察日 {data.tradeDate}</small>
        </div>
        <div className="cp-indices">
          {data.indices.map((item) => (
            <IndexCard key={item.symbol} item={item} />
          ))}
        </div>
        <p className="cp-caption">
          {data.source} · 可知截止 {momentText(data.knownAt)} · 发布于 {momentText(data.availableAt)}
        </p>
        {data.dataVersion && <small className="cp-version">数据版本 {data.dataVersion}</small>}
      </section>
      <section className="paper monitor-panel cp-panel">
        <div className="cp-head">
          <h2>市场广度</h2>
          <small>
            {{ daily: "日线统计", minute: "分钟统计", unpublished: "暂无已发布统计" }[data.basis] ??
              data.basis}
          </small>
        </div>
        <div className="cp-table-wrap" tabIndex={0} aria-label="沪深北市场广度">
          <table className="cp-table">
            <thead>
              <tr>
                <th>市场</th>
                <th>上涨</th>
                <th>平盘</th>
                <th>下跌</th>
                <th>涨停 / 跌停</th>
                <th>停牌</th>
                <th>缺行情 / 方向未知</th>
                <th>已报价 / 范围</th>
              </tr>
            </thead>
            <tbody>
              {data.venues.map((v) => (
                <BreadthRow key={v.venue} v={v} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="cp-caption">
          涨跌比例按方向已知的股票计算。覆盖率按本地股票范围计算，包含已报价股票及已核实停牌的股票。
        </p>
        {data.notes.length > 0 && (
          <details>
            <summary>统计口径与覆盖</summary>
            <ul>
              {data.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <Turnover venues={data.venues} />
    </>
  );
}

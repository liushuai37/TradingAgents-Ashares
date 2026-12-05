import { useState } from "react";
import { minuteHref } from "./frameworks/minute-route";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

type ReceiptSlot = {
  minute: string;
  due: boolean;
  expected: number | null;
  onTimeLive: number | null;
  lateLive: number | null;
  repair: number | null;
  historical: number | null;
  unverified: number | null;
  packetOnly: number;
  unknownPacket: number;
  missing: number | null;
  outsideExpected: number;
  maxLiveDelayMs: number | null;
  firstPublishedAt: string | null;
  endpoint: string | null;
};
export type MinuteReceiptReport = {
  tradeDate: string;
  knownAt: string;
  dataVersion: string | null;
  symbol: string | null;
  listedStocks: number;
  unknownCalendarStocks: number;
  dueMinutes: number;
  historyExpired: boolean;
  historyUnavailable: boolean;
  onTimeThresholdSeconds: number;
  rows: ReceiptSlot[];
};
const stamp = (s: string) =>
  new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const display = (n: number | null) => (n === null ? "—" : n.toLocaleString("zh-CN"));
const receiptCounts = [
  ["expected", "应收"],
  ["onTimeLive", "准时实时"],
  ["lateLive", "延迟实时"],
  ["repair", "当日补采"],
  ["historical", "历史入库"],
  ["packetOnly", "临时回补"],
  ["unverified", "来源待核实"],
  ["unknownPacket", "旧包分钟未知"],
  ["missing", "缺口"],
  ["outsideExpected", "应收范围外"],
] as const;

export function MinuteReceiptTable({ report }: { report: MinuteReceiptReport }) {
  return (
    <>
      <p className="collection-note">
        {report.symbol ?? "全市场"} · 已登记在市 {report.listedStocks.toLocaleString("zh-CN")} 只 ·
        交易日历待核实 {report.unknownCalendarStocks} 只 · 已到期 {report.dueMinutes} 个交易分钟
        {" · "}截至 <time dateTime={report.knownAt}>{stamp(report.knownAt)}</time>（北京时间）
      </p>
      <p className="collection-note">
        准时按分钟收盘至首个有效行情版本可见的延迟计算，阈值 {report.onTimeThresholdSeconds} 秒。
        实时采集以关联的成功执行回执核实。历史入库展示正式版本，临时回补展示仅能从回补包核实的分钟。
        缺口按已登记、已开市且非全天停牌的股票计算，回补包已知分钟计入实收。「应收范围外」是各类实收中未纳入应收的数量。
      </p>
      {report.symbol && report.rows.some((row) => row.packetOnly > 0) && (
        <p className="collection-note">
          临时回补的可见时间取监控首次确认该包已提交的时刻。原始取得时间可在个股页核对。{" "}
          <a href={minuteHref(report.symbol, { day: report.tradeDate })}>查看该日当前的历史回补详情</a>
        </p>
      )}
      {report.listedStocks === 0 && (
        <p role="status">截至该观察时刻，所选范围缺少在市股票登记，应收和缺口待核实。</p>
      )}
      {report.historyUnavailable && (
        <p role="status">
          {report.historyExpired
            ? "截至观察时刻已确认分钟版本过期。"
            : "现有档案无法还原该观察时刻的分钟版本。"}
          实时覆盖与延迟待核实。仍可查看当时已经可见的历史回补回执。
        </p>
      )}
      {report.rows.length === 0 ? (
        <p role="status">尚未到首个分钟的采集时间。</p>
      ) : (
        <section aria-label="分钟实收回执" className="collection-table-scroll" style={{ maxHeight: "32rem" }}>
          <table className="collection-table">
            <thead>
              <tr>
                {[
                  "收盘分钟",
                  ...receiptCounts.map(([, label]) => label),
                  "最大实时延迟",
                  ...(report.symbol ? ["首次核实可见 / 接口"] : []),
                ].map((label) => (
                  <th scope="col" key={label}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr key={row.minute}>
                  <th scope="row">
                    {row.minute}
                    {!row.due && <small>未到期</small>}
                  </th>
                  {receiptCounts.map(([field]) => (
                    <td key={field}>{display(row[field])}</td>
                  ))}
                  <td>
                    {row.maxLiveDelayMs === null
                      ? "—"
                      : (row.maxLiveDelayMs / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 3 }) +
                        " 秒"}
                  </td>
                  {report.symbol && (
                    <td>
                      {row.firstPublishedAt ? (
                        <time dateTime={row.firstPublishedAt}>{stamp(row.firstPublishedAt)}</time>
                      ) : (
                        "—"
                      )}
                      {row.endpoint && <small>{row.endpoint}</small>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

export default function MinuteReceiptPanel({
  date,
  today,
  selectedSymbol,
}: {
  date: string;
  today: string;
  selectedSymbol: string;
}) {
  const [open, setOpen] = useState(false);
  const initial = {
    symbol: /^\d{6}\.(SH|SZ|BJ)$/.test(selectedSymbol) ? selectedSymbol : "",
    minute: "",
    boundary: "",
  };
  const [draft, setDraft] = useState(initial);
  const [filter, setFilter] = useState(initial);
  const params = new URLSearchParams({ date });
  if (filter.minute) params.set("minute", filter.minute);
  if (filter.symbol) params.set("symbol", filter.symbol);
  if (filter.boundary) {
    const seconds = filter.boundary.length === 16 ? ":00" : "";
    params.set("knownAt", `${filter.boundary}${seconds}+08:00`);
  }
  const report = useMonitorSnapshot<MinuteReceiptReport>(
    open ? `/api/market-monitor/minute-receipts?${params}` : null,
    date === today && !filter.boundary,
  );
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>分钟实收与发布延迟</summary>
      <form
        className="collection-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          setFilter({ ...draft });
          report.refresh();
        }}
      >
        <label>
          股票代码{" "}
          <input
            type="search"
            value={draft.symbol}
            placeholder="全市场"
            pattern="[0-9]{6}\.(SH|SZ|BJ)"
            onChange={(event) => setDraft({ ...draft, symbol: event.target.value.trim().toUpperCase() })}
          />
        </label>
        <label>
          收盘分钟{" "}
          <input
            type="time"
            value={draft.minute}
            onChange={(event) => setDraft({ ...draft, minute: event.target.value })}
          />
        </label>
        <label>
          观察时刻（北京时间）{" "}
          <input
            type="datetime-local"
            step="1"
            value={draft.boundary}
            onChange={(event) => setDraft({ ...draft, boundary: event.target.value })}
          />
        </label>
        <button className="plain-button" type="submit">
          查询实收
        </button>
      </form>
      <p className="collection-note">
        留空时按当前已知数据查询。全市场默认展示最近到期分钟，指定股票默认展示全天各分钟。
      </p>
      {report.error && (
        <p role="alert" className="error-note">
          无法读取分钟回执。{report.error}
        </p>
      )}
      {report.loading && !report.data && <p role="status">读取分钟回执…</p>}
      {report.data && <MinuteReceiptTable report={report.data} />}
    </details>
  );
}

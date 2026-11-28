import { useMemo, useState } from "react";
import { CandleChart } from "./CandleChart";
import { candlesFor, type EvidenceSeries } from "./evidence-bars";
import { methodOverlay } from "./method-overlays";
import { type Portfolio, type Replay, shown, type Trade, useSnapshot } from "./review-data";
import { api, taskHref } from "./task-data";

export function plottedTrades(series: EvidenceSeries, trades: Trade[], asOf: string) {
  if (series.priceBasis !== "unadjusted" || series.currency !== "CNY") return [];
  const dates = new Set(candlesFor(series.bars).map((c) => c.timestamp));
  return trades.filter(
    (t) => t.symbol === series.symbol && t.date <= asOf && dates.has(Date.parse(t.date + "T00:00:00+08:00")),
  );
}
export function TradeChart({ portfolio }: { portfolio: Portfolio }) {
  const [symbol, setSymbol] = useState(""),
    [selected, setSelected] = useState("");
  const symbols = portfolio.positions.filter((h) => h.mark);
  const position = symbols.find((h) => h.symbol === symbol),
    mark = position?.mark;
  const snap = useSnapshot<Replay>(
    mark ? api + "/" + encodeURIComponent(mark.taskId) + "/replay?asOf=" + encodeURIComponent(mark.date) : "",
  );
  const series = snap.data?.priceSeries.find((s) => s.symbol === symbol && s.evidence === mark?.evidence);
  const fills = useMemo(
    () => portfolio.trades.filter((t) => t.symbol === symbol),
    [portfolio.trades, symbol],
  );
  const bars = useMemo(() => (series ? candlesFor(series.bars) : []), [series]);
  const placed = useMemo(
    () => (series ? plottedTrades(series, fills, portfolio.asOf) : []),
    [series, fills, portfolio.asOf],
  );
  const layers = useMemo(
    () =>
      placed.map((t) => ({
        overlay: methodOverlay(
          {
            id: t.id,
            kind: "point",
            label: t.side === "buy" ? "买入" : "卖出",
            points: [{ date: t.date, price: t.price }],
            confirmedAt: t.date,
            evidenceIds: t.evidence ? [t.evidence] : [],
          },
          t.id,
        ),
        evidence: t.id,
      })),
    [placed],
  );
  const trade = placed.find((t) => t.id === selected);
  if (!symbols.length) return null;
  return (
    <section>
      <label className="review-field">
        在 K 线上复核人工成交
        <select
          value={symbol}
          onChange={(e) => {
            setSymbol(e.target.value);
            setSelected("");
          }}
        >
          <option value="">选择估值行情</option>
          {symbols.map((h) => (
            <option key={h.symbol} value={h.symbol}>
              {h.symbol} · {h.mark?.date} · {h.mark?.source}
            </option>
          ))}
        </select>
      </label>
      {symbol && (
        <>
          {snap.error ? (
            <p role="alert">{snap.error}</p>
          ) : !snap.data ? (
            <p role="status">正在读取冻结的行情证据…</p>
          ) : (
            <>
              <p className="muted">
                估值引用 {mark?.evidence} · 原始未复权日线 · {placed.length} 笔成交可定位，
                {fills.length - placed.length} 笔缺少对应日线。
              </p>
              {bars.length > 0 && (
                <CandleChart
                  data={bars}
                  symbol={symbol}
                  period="day"
                  studyLayers={layers}
                  onStudyEvidence={setSelected}
                />
              )}
              {trade && (
                <p role="status">
                  {trade.date} {trade.time} · {trade.side === "buy" ? "买入" : "卖出"} {trade.quantity} 股 ·{" "}
                  {shown(trade.price, " 元")} · {trade.judgment}{" "}
                  {trade.taskId ? (
                    <a href={taskHref(trade.taskId, "report")}>依据 {trade.evidence}</a>
                  ) : (
                    "独立录入"
                  )}
                </p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

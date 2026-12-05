import { isCalendarDate } from "../../src/contracts/dates";
import { shanghaiToday } from "./dataset-query";
import { reviewLink, type Trade } from "./review-data";
import { sessionHref, type sessionRoute } from "./session-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

type SessionLedger = {
  asOf: string;
  knownAt?: string | null;
  sessionQuantity: number | null;
  stockQuantity: number | null;
  unknownRecordedAtCount?: number;
  trades: (Trade & { actualAt: string; recordedAt: string | null })[];
  voidedTrades?: Trade[];
  messages: { type: string; tradeId: string; actualAt: string; recordedAt: string | null; text: string }[];
};
function shares(quantity: number | null) {
  return quantity === null ? "数量待核实" : `${quantity.toLocaleString("zh-CN")} 股`;
}
export function LedgerFacts({ data }: { data: SessionLedger }) {
  return (
    <>
      <p>
        该股总持仓 <strong>{shares(data.stockQuantity)}</strong> · 本会话关联股数{" "}
        <strong>{shares(data.sessionQuantity)}</strong>
      </p>
      {!!data.unknownRecordedAtCount && (
        <p>有 {data.unknownRecordedAtCount} 笔旧成交缺少录入时刻，无法核实在该时点是否已知。</p>
      )}
      {data.trades.length ? (
        <div className="session-trade-table">
          <table>
            <caption>本会话实际成交</caption>
            <thead>
              <tr>
                {["成交时间", "录入时间", "策略", "方向", "股数", "成交价", "费用", "成交修订"].map(
                  (item) => (
                    <th key={item} scope="col">
                      {item}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {data.trades.map((trade) => (
                <tr key={trade.id}>
                  <td>{trade.actualAt || [trade.date, trade.time].filter(Boolean).join(" ")}</td>
                  <td>{trade.recordedAt || "未记录"}</td>
                  <td>{trade.strategy || "未记录"}</td>
                  <td>{trade.side === "buy" ? "买入" : "卖出"}</td>
                  <td>{trade.quantity}</td>
                  <td>{trade.price}</td>
                  <td>{trade.fees}</td>
                  <td>
                    {trade.revision ? "版本 " + trade.revision : "版本未记录"} {trade.correctedAt}{" "}
                    {trade.correctionReason}
                    {!data.knownAt && (
                      <>
                        {" "}
                        ·{" "}
                        <a href={reviewLink("portfolio", { mode: trade.mode, trade: trade.id })}>
                          打开当前成交记录
                        </a>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>该时点没有可核实的关联成交。</p>
      )}
      {!!data.voidedTrades?.length && (
        <details>
          <summary>已作废的关联成交（{data.voidedTrades.length}）</summary>
          <ul>
            {data.voidedTrades.map((trade) => (
              <li key={trade.id}>
                {trade.id} · 版本 {trade.revision} · {trade.correctedAt} · {trade.correctionReason}
                {!data.knownAt && (
                  <>
                    {" "}
                    ·{" "}
                    <a href={reviewLink("portfolio", { mode: trade.mode, trade: trade.id })}>打开作废记录</a>
                  </>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {data.messages.length > 0 && (
        <details className="session-trade-messages">
          <summary>成交流水生成的会话消息（{data.messages.length}）</summary>
          <ul>
            {data.messages.map((msg) => (
              <li key={msg.tradeId + msg.type + msg.recordedAt}>{msg.text}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
export function SessionTrades({ route }: { route: ReturnType<typeof sessionRoute> }) {
  const today = shanghaiToday();
  const date = route.asOf || today;
  const params = new URLSearchParams({ asOf: date });
  if (route.knownAt) params.set("knownAt", route.knownAt);
  const valid = isCalendarDate(date) && date <= today;
  const result = useMonitorSnapshot<SessionLedger>(
    valid ? `/api/research/portfolio/sessions/${encodeURIComponent(route.session)}/trades?${params}` : null,
    !route.asOf,
  );
  return (
    <section className="paper session-runs">
      <h2>实际持仓与成交</h2>
      {route.knownAt ? (
        <p>
          研究截止 {date}，仅含报告生成时已知的成交（{route.knownAt}）。{" "}
          <a className="text-action" href={sessionHref({ ...route, asOf: "", knownAt: "" })}>
            查看当前持仓
          </a>
        </p>
      ) : (
        <label className="session-asof">
          成交截止日
          <input
            type="date"
            value={valid ? date : ""}
            max={today}
            onChange={(e) => {
              if (e.target.value) window.location.hash = sessionHref({ ...route, asOf: e.target.value });
            }}
          />
        </label>
      )}
      {!valid && (
        <p role="alert" className="error-note">
          成交截止日无效。<a href={sessionHref({ ...route, asOf: "", knownAt: "" })}>返回当前持仓</a>
        </p>
      )}
      {result.error && (
        <p role="alert" className="error-note">
          {result.error}{" "}
          <button type="button" onClick={result.refresh}>
            重试
          </button>
        </p>
      )}
      {valid && !result.data && !result.error && <p role="status">正在读取会话成交…</p>}
      {result.data &&
        (!route.knownAt ||
        (result.data.knownAt && Date.parse(result.data.knownAt) === Date.parse(route.knownAt)) ? (
          <LedgerFacts data={result.data} />
        ) : (
          <p role="alert">当前服务未确认报告生成时点，无法显示该时点的持仓。</p>
        ))}
    </section>
  );
}

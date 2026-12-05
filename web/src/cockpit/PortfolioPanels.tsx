import { useEffect, useState } from "react";
import { stockCockpitHref } from "./stock-route";
import { frameworkName } from "../frameworks/framework-route";
import { InstrumentPicker } from "../InstrumentPicker";
import { DisclosureEvidence } from "../PortfolioDisclosures";
import { AnnouncementCoverage, AnnouncementEvidence } from "../PortfolioAnnouncements";
import { StrategyRiskLinks } from "../StrategyRiskLinks";
import { StrategySessionLink } from "./StrategySessionLink";
import { sessionHref } from "../session-data";
import { riskHref, type RiskCutoff } from "../risk-data";
import { request, statusText, taskHref } from "../task-data";
import {
  type CockpitPortfolio,
  type AccountMode,
  type CockpitStock,
  momentText,
  numberText,
  pct,
  priceDirection,
} from "./cockpit-data";

const monitorLabels: Record<string, string> = {
  unknown: "未核实",
  awaiting_evaluation: "待首次估值",
  disabled: "已停用",
  observed: "已估值",
  prior_close: "参考前收盘",
  overdue: "监控逾期",
  unavailable: "报价不可用",
  failed: "执行失败",
  missing: "暂无行情",
  enabled: "监控中",
  inactive: "未启用",
  not_configured: "未配置",
  older_minute: "使用较早分钟报价",
  calendar_unknown: "交易日历待核实",
  awaiting_daily_close: "等待正式收盘报价",
};
const eventStatus: Record<string, string> = {
  ...statusText,
  confirmed: "已确认",
  candidate: "候选",
  submitted: "已提交",
  observed: "已留存",
};
function Facts({ values }: { values: [string, string][] }) {
  return (
    <dl className="cp-metrics">
      {values.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
export function StockCarousel({
  stocks,
  mode,
  title,
  asOf,
  alerts = [],
  riskLinks,
  allowEdit,
  onRemove,
  pending = false,
}: {
  stocks: CockpitStock[];
  mode: AccountMode;
  title: string;
  asOf?: string;
  alerts?: CockpitPortfolio["alerts"];
  riskLinks?: {back:string;cutoff?:RiskCutoff;snapshot?:string};
  allowEdit?: boolean;
  onRemove?: (symbol: string) => void;
  pending?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState("");
  const [paused, setPaused] = useState(false);
  const [interaction, setInteraction] = useState(false);
  const [hover, setHover] = useState(false);
  const term = filter.trim().toUpperCase();
  const items = stocks.filter((s) => (s.symbol + " " + (s.name ?? "")).toUpperCase().includes(term));
  const pos = Math.max(
    0,
    items.findIndex((s) => s.symbol === selected),
  );
  const stock = items[pos];
  const stockHref = stock && stockCockpitHref({ mode, asOf, ...riskLinks?.cutoff, snapshot: riskLinks?.snapshot }, stock.symbol);
  const next = items.length ? items[(pos + 1) % items.length]?.symbol : undefined;
  useEffect(() => {
    if (paused || interaction || hover || term || items.length < 2 || !next) return;
    const timer = window.setTimeout(() => setSelected(next), 10000);
    return () => window.clearTimeout(timer);
  }, [paused, interaction, hover, term, items.length, next]);
  function step(n: number) {
    setSelected(items[(pos + n + items.length) % items.length]!.symbol);
    setPaused(true);
  }
  return (
    <section
      className="cp-carousel"
      aria-label={title}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setInteraction(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setInteraction(false);
      }}
    >
      <div className="cp-head">
        <h3>
          {title} <span className="cp-count">{stocks.length}</span>
        </h3>
        {stocks.length > 1 && (
          <label>
            <span className="sr-only">筛选{title}</span>
            <input
              type="search"
              placeholder="搜索代码或名称"
              aria-label={"筛选" + title}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>
        )}
      </div>
      {stock ? (
        <>
          {items.length > 1 && (
            <div className="cp-pager">
              <select
                aria-label={"选择" + title}
                value={stock.symbol}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setPaused(true);
                }}
              >
                {items.map((s) => (
                  <option key={s.symbol} value={s.symbol}>
                    {s.name ? s.name + " · " : ""}
                    {s.symbol}
                  </option>
                ))}
              </select>
              <button type="button" onClick={() => step(-1)}>
                上一只
              </button>
              <span>
                {pos + 1} / {items.length}
              </span>
              <button type="button" onClick={() => step(1)}>
                下一只
              </button>
              <button type="button" aria-pressed={paused} onClick={() => setPaused((v) => !v)}>
                {paused ? "继续轮播" : "暂停轮播"}
              </button>
            </div>
          )}
          <div className="cp-stock-head">
            <a href={stockHref}>
              {stock.name && stock.name + " · "}
              {stock.symbol} ↗
            </a>
            <span>
              {numberText(stock.quote?.price)} 元{" "}
              <b className={priceDirection(stock.changePct)}>{pct(stock.changePct, true)}</b>
            </span>
          </div>
          <p className="cp-caption">
            {stock.quote
              ? [
                  stock.quote.source,
                  { minute: "分钟行情", daily: "日收盘", "saved-daily": "留存收盘价" }[stock.quote.kind] ??
                    stock.quote.kind,
                  momentText(stock.quote.quotedAt ?? stock.quote.date),
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "暂无可见报价"}
          </p>
          {stock.required !== false && (
            <Facts
              values={[
                ["持股（股）", numberText(stock.quantity)],
                ["占用成本（元）", numberText(stock.cost)],
                ["持仓市值（元）", numberText(stock.value)],
                ["账户占比", pct(stock.weightPct)],
                ["浮动盈亏（元）", numberText(stock.unrealized)],
                ["已实现盈亏（元）", numberText(stock.realized)],
              ]}
            />
          )}
          <p>
            <strong>研究框架</strong>　
            {stock.frameworks.length
              ? stock.frameworks
                  .map(
                    (f) => frameworkName(f.frameworkId) + " · " + f.samplingPeriod,
                  )
                  .join("、")
              : "暂无已知配置"}
          </p>
          <p>
            <strong>缠论专项研究信号</strong>　
            {stock.signal ? (
              <>
                {stock.signal.kind} · {eventStatus[stock.signal.status] ?? stock.signal.status}
                {" · 信号可见于 "}{momentText(stock.signal.at)}
                {stock.signal.recordedAt && " · 工具留存于 " + momentText(stock.signal.recordedAt)}
                {stock.signal.sourceTool && " · 来源 " + stock.signal.sourceTool}
                {stock.signal.engineVersion && " · 引擎 " + stock.signal.engineVersion}
                {stock.signal.ruleVersion && " · 信号规则 " + stock.signal.ruleVersion}
                {stock.signal.evidence && " · 证据 " + stock.signal.evidence}
                {stock.signal.runId && (
                  <> · <a href={taskHref(stock.signal.runId, stock.signal.reportAvailable ? "report" : "overview")}>
                    {stock.signal.reportAvailable ? "查看来源报告" : "查看来源轮次"}
                  </a></>
                )}
              </>
            ) : "暂无留存信号"}
          </p>
          <p>
            <strong>监控状态</strong>　
            {monitorLabels[stock.monitorStatus ?? "unknown"] ?? stock.monitorStatus}
          </p>
          {alerts.some((r) => r.symbol === stock.symbol) && (
            <p className="cp-risk-summary">
              <strong>风险摘要</strong>　
              {alerts
                .filter((r) => r.symbol === stock.symbol)
                .map((r) => r.message)
                .join(" ")}
            </p>
          )}
          {stock.strategies.length > 0 && (
            <details>
              <summary>分策略仓位</summary>
              <div className="cp-table-wrap">
                <table className="cp-table">
                  <thead>
                    <tr>
                      <th>策略</th>
                      <th>股数</th>
                      <th>剩余成本（元）</th>
                      <th>可卖（股）</th>
                      <th>成交归属会话</th>
                      {riskLinks && <th>策略风控</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {stock.strategies.map((s) => (
                      <tr key={s.strategy}>
                        <th scope="row">{s.strategy}</th>
                        <td>{numberText(s.quantity)}</td>
                        <td>{numberText(s.cost)}</td>
                        <td>{numberText(s.sellableQuantity)}</td>
                        <td><StrategySessionLink position={s} symbol={stock.symbol} cutoff={riskLinks?.cutoff} /></td>
                        {riskLinks && <td><StrategyRiskLinks scope={{mode,symbol:stock.symbol,strategy:s.strategy,cutoff:riskLinks.cutoff}} back={riskLinks.back} /></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <nav className="monitor-links">
            <a href={stockHref}>进入个股驾驶舱</a>
            {!riskLinks?.cutoff && <a href={sessionHref({ symbol: stock.symbol })}>该股全部研究会话</a>}
            {allowEdit && !stock.required && stock.watchlisted && (
              <button type="button" disabled={pending} onClick={() => onRemove?.(stock.symbol)}>
                取消关注
              </button>
            )}
          </nav>
        </>
      ) : (
        <p className="cp-empty">{term ? "没有匹配的股票。" : "此时点暂无" + title + "。"}</p>
      )}
    </section>
  );
}

export function PortfolioPanels({
  data,
  editable,
  onChange,
  snapshotId,
}: {
  data: CockpitPortfolio;
  editable: boolean;
  onChange: () => void;
  snapshotId?: string;
}) {
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function watch(symbol: string, method: "PUT" | "DELETE") {
    if (!symbol || !editable || pending) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await request(
        "/api/cockpit/watchlist/" +
          encodeURIComponent(symbol) +
          "?" +
          new URLSearchParams({ mode: data.mode }),
        { method },
      );
      if (method === "PUT") setSelected("");
      setNotice(symbol + (method === "PUT" ? " 已加入关注。" : " 已取消关注。"));
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新自选失败。");
    } finally {
      setPending(false);
    }
  }
  const a = data.account;
  const riskLinks = {
    snapshot: snapshotId,
    back:typeof window !== "undefined" ? window.location.hash : "#view=monitor",
    cutoff:editable ? undefined : {asOf:data.asOf,knownAt:data.knownAt},
  };
  return (
    <>
      <section className="paper monitor-panel cp-panel">
        <div className="cp-head">
          <h2>账户资产</h2>
          <small>
            {data.mode === "offline" ? "离线演练" : "正式账户"} · {a.currency} · {momentText(data.knownAt)}
          </small>
        </div>
        <Facts
          values={[
            ["总资产（元）", numberText(a.totalAssets)],
            ["可用资金（元）", numberText(a.cash)],
            ["持仓市值（元）", numberText(a.marketValue)],
            ["仓位比例", pct(a.positionPct)],
            ["浮动盈亏（元）", numberText(a.unrealized)],
            ["累计盈亏（元）", numberText(a.pnl)],
          ]}
        />
        {!a.openingKnown && <p className="cp-caption">缺少该时点的期初资金记录，现金与总资产待核实。</p>}
      </section>
      <section className="paper monitor-panel cp-panel">
        <div className="cp-head">
          <h2>风险提醒</h2>
          <small>{data.alerts.length} 条</small>
        </div>
        {data.alerts.length ? (
          <ul className="cp-alerts">
            {data.alerts.map((r, i) => {
              const section = r.kind.startsWith("announcement_") ? "announcements" : r.kind.startsWith("disclosure_") ? "disclosures" : undefined;
              const label = section === "announcements" ? "持仓公告" : section === "disclosures" ? "审计披露" : "规则与报价";
              return (
              <li key={[r.symbol, r.kind, r.at, i].join("-")}>
                <a href={stockCockpitHref({mode:data.mode, asOf:data.asOf, ...riskLinks.cutoff, snapshot:snapshotId},r.symbol)}>{r.symbol}</a>　{r.message}{" "}
                {r.at && <small>{momentText(r.at)}</small>}
                {r.strategy && <> · <a href={riskHref(
                  {mode:data.mode,symbol:r.symbol,strategy:r.strategy,cutoff:riskLinks.cutoff},
                  riskLinks.back, section,
                )}>查看{r.strategy}{label}</a></>}
                {r.disclosure && (
                  <details>
                    <summary>查看本条提醒的审计证据</summary>
                    <DisclosureEvidence record={r.disclosure} />
                  </details>
                )}
                {r.announcement && <details><summary>查看本条提醒的公告证据</summary><AnnouncementEvidence record={r.announcement} /></details>}
                {section === "announcements" && r.coverage && <details><summary>查看公告采集覆盖</summary><AnnouncementCoverage coverage={r.coverage} /></details>}
              </li>
              );
            })}
          </ul>
        ) : (
          <p className="cp-empty">此时点暂无已记录的提醒。</p>
        )}
      </section>
      <section className="paper monitor-panel cp-panel">
        <h2>股票监控</h2>
        <div className="cp-stocks">
          <StockCarousel stocks={data.holdings} mode={data.mode} title="持仓股票" asOf={data.asOf} alerts={data.alerts} riskLinks={riskLinks} />
          <StockCarousel
            stocks={data.watchlist}
            mode={data.mode}
            title="其他关注股票"
            asOf={data.asOf}
            alerts={data.alerts}
            riskLinks={riskLinks}
            allowEdit={editable}
            onRemove={(s) => void watch(s, "DELETE")}
            pending={pending}
          />
        </div>
        {editable && (
          <form
            className="monitor-picker cp-watch"
            onSubmit={(e) => {
              e.preventDefault();
              void watch(selected, "PUT");
            }}
          >
            <InstrumentPicker
              id="cockpit-watch"
              kind="stock"
              label="添加关注股票"
              value={selected}
              onChange={setSelected}
            />
            <button type="submit" className="plain-button" disabled={!selected || pending}>
              加入关注
            </button>
          </form>
        )}
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
      </section>
      <section className="paper monitor-panel cp-panel">
        <div className="cp-head">
          <h2>研究事件与报告</h2>
          <a href={sessionHref({})}>会话中心 ↗</a>
        </div>
        {data.events.length ? (
          <ul className="cp-events">
            {data.events.map((e, i) => (
              <li key={[e.runId, e.kind, e.at, i].join("-")}>
                <div>
                  <strong>{e.title}</strong>
                  <small>
                    {[e.symbol, eventStatus[e.status] ?? e.status, momentText(e.at)]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                </div>
                <nav className="monitor-links">
                  {e.runId && (
                    <a href={taskHref(e.runId, e.status === "succeeded" ? "report" : "studio")}>
                      {e.status === "succeeded" ? "查看报告" : "执行记录"}
                    </a>
                  )}
                  {e.sessionId && <a href={sessionHref({ session: e.sessionId })}>会话</a>}
                </nav>
              </li>
            ))}
          </ul>
        ) : (
          <p className="cp-empty">此时点暂无已记录的研究事件。</p>
        )}
      </section>
    </>
  );
}

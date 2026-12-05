import { useMemo } from "react";
import { CandleChart } from "../CandleChart";
import { shanghaiToday } from "../dataset-query";
import { MethodTable } from "../MethodReadout";
import { frameworkName } from "../frameworks/framework-route";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import type { FrozenCockpit } from "./CockpitSnapshots";
import { type CockpitPortfolio, momentText, numberText } from "./cockpit-data";
import { sameInstant, stockCockpitHref, type StockScope } from "./stock-route";
import { StrategySessionLink } from "./StrategySessionLink";

type Bar = {
  date: string;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  volumeHands: string | null;
  amountYuan: string | null;
  source: string;
  availableAt: string;
};
type Observation = {
  symbol: string;
  mode: string;
  asOf: string;
  knownAt: string;
  snapshotId: string | null;
  dataVersion: string | null;
  daily: { status: string; reason: string | null; from: string; rows: Bar[] };
  frameworks: {
    instanceId: string;
    frameworkId: string;
    samplingPeriod: string;
    status: string;
    reason?: string | null;
    observation: {
      asOf: string;
      dataVersion?: string | null;
      ruleVersion?: string | null;
      stateId?: string | null;
      summary?: unknown;
      availableAt?: string;
    } | null;
  }[];
};

export function ReadOnlyStockFacts({
  symbol,
  portfolio,
  frozen,
}: {
  symbol: string;
  portfolio: CockpitPortfolio;
  frozen: boolean;
}) {
  const stock = [...portfolio.holdings, ...portfolio.watchlist].find((row) => row.symbol === symbol);
  const alerts = portfolio.alerts.filter((row) => row.symbol === symbol);
  return (
    <section className="paper monitor-panel">
      <h2>{frozen ? "快照中留存的个股记录" : "当时的持仓与监控"}</h2>
      <p>账户记录截止 {momentText(portfolio.knownAt)}（上海）</p>
      {stock ? (
        <>
          <p>
            {stock.name || stock.symbol} · {stock.required ? "持仓" : "关注"} · 持仓{" "}
            {numberText(stock.quantity)} 股 · 监控报价 {numberText(stock.quote?.price)} 元
          </p>
          {stock.quote && (
            <p>
              报价来源 {stock.quote.source} · {momentText(stock.quote.quotedAt ?? stock.quote.date)}
            </p>
          )}
          <MethodTable
            caption="分策略持仓"
            headings={["策略", "持仓（股）", "可卖（股）", "剩余成本（元）", "成交归属会话"]}
            rows={stock.strategies.map((s) => [
              s.strategy,
              numberText(s.quantity),
              numberText(s.sellableQuantity),
              numberText(s.cost),
              <StrategySessionLink
                key={s.strategy}
                position={s}
                symbol={symbol}
                cutoff={{ asOf: portfolio.asOf, knownAt: portfolio.knownAt }}
              />,
            ])}
          />
          {stock.frameworks.length > 0 && (
            <p>
              已启用框架 ·{" "}
              {stock.frameworks.map((f) => frameworkName(f.frameworkId) + " " + f.samplingPeriod).join("、")}
            </p>
          )}
          {stock.signal && (
            <p>
              已留存信号 · {stock.signal.kind} · {momentText(stock.signal.at)}
            </p>
          )}
        </>
      ) : (
        <p>{frozen ? "这份快照没有收录该股的持仓或关注记录。" : "截至所选时点，该股没有持仓或关注记录。"}</p>
      )}
      {alerts.length > 0 && (
        <ul>
          {alerts.map((a, i) => (
            <li key={[a.kind, a.at, i].join("-")}>
              {a.strategy} {a.message}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function StockObservation({ data }: { data: Observation }) {
  const candles = useMemo(
    () =>
      data.daily.rows.flatMap((r) => {
        if ([r.open, r.high, r.low, r.close].some((v) => v == null || !Number.isFinite(Number(v)))) return [];
        return [
          {
            timestamp: Date.parse(r.date + "T15:00:00+08:00"),
            open: Number(r.open),
            high: Number(r.high),
            low: Number(r.low),
            close: Number(r.close),
            ...(r.volumeHands == null ? {} : { volume: Number(r.volumeHands) }),
          },
        ];
      }),
    [data.daily.rows],
  );
  return (
    <>
      <section className="paper monitor-panel">
        <h2>近 30 天日 K 线</h2>
        <p>
          {data.daily.from} — {data.asOf} · 原始未复权 · 已发布 {data.daily.rows.length} 根
        </p>
        {data.dataVersion && <p className="monitor-digest">行情版本 {data.dataVersion}</p>}
        {data.daily.reason && <p>{data.daily.reason}</p>}
        {candles.length > 0 && (
          <CandleChart
            data={candles}
            period="day"
            symbol={data.symbol}
            showControls={false}
            volumePrecision={2}
            ariaLabel={data.symbol + " 截止时点的日 K 线"}
          />
        )}
        {data.daily.rows.length > 0 && (
          <details>
            <summary>逐日行情与发布时间</summary>
            <MethodTable
              caption="当时可知的日线"
              headings={[
                "日期",
                "开",
                "高",
                "低",
                "收",
                "成交量（手）",
                "成交额（元）",
                "来源",
                "发布时间（上海）",
              ]}
              rows={data.daily.rows.map((r) => [
                r.date,
                r.open ?? "—",
                r.high ?? "—",
                r.low ?? "—",
                r.close ?? "—",
                r.volumeHands ?? "—",
                r.amountYuan ?? "—",
                r.source,
                momentText(r.availableAt),
              ])}
            />
          </details>
        )}
      </section>
      <section className="paper monitor-panel">
        <h2>
          {shanghaiToday(Date.parse(data.knownAt)) > data.asOf
            ? "截至补采时点的框架观察"
            : "当时可知的框架观察"}
        </h2>
        <p>归档查询截止 {momentText(data.knownAt)}（上海）</p>
        {data.frameworks.length ? (
          <ul>
            {data.frameworks.map((f) => (
              <li key={f.instanceId}>
                <strong>
                  {frameworkName(f.frameworkId)} · {f.samplingPeriod}
                </strong>{" "}
                · {f.instanceId}
                {f.observation ? (
                  <>
                    <p>
                      观察日 {f.observation.asOf} · 可知于 {momentText(f.observation.availableAt)}（上海）
                    </p>
                    {f.observation.summary != null && (
                      <pre className="stock-observation-summary">
                        {typeof f.observation.summary === "string"
                          ? f.observation.summary
                          : JSON.stringify(f.observation.summary, null, 2)}
                      </pre>
                    )}
                    <p className="monitor-digest">
                      {[
                        f.observation.stateId && "状态 " + f.observation.stateId,
                        f.observation.dataVersion && "数据版本 " + f.observation.dataVersion,
                        f.observation.ruleVersion && "规则 " + f.observation.ruleVersion,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </>
                ) : (
                  <p>{f.reason || "截至此时点暂无已归档观察。"}</p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>此时点没有可核实的已启用实例。</p>
        )}
      </section>
    </>
  );
}

export default function HistoricalStock({ symbol, scope }: { symbol: string; scope: StockScope }) {
  const ref = scope.snapshot || scope.sourceSnapshot;
  const retrospective = Boolean(scope.knownAt && shanghaiToday(Date.parse(scope.knownAt)) > scope.asOf);
  const archived = useMonitorSnapshot<FrozenCockpit>(
    ref ? "/api/cockpit/snapshots/" + encodeURIComponent(ref) : null,
    false,
  );
  const archive = archived.data;
  const mismatch =
    archive &&
    (archive.id !== ref ||
      archive.mode !== scope.mode ||
      archive.asOf !== scope.asOf ||
      (scope.snapshot && scope.knownAt && !sameInstant(archive.knownAt, scope.knownAt)) ||
      (scope.sourceSnapshot && Date.parse(scope.knownAt) <= Date.parse(archive.knownAt)));
  const known = ref && (!archive || mismatch) ? undefined : scope.snapshot ? archive?.knownAt : scope.knownAt;
  const params = new URLSearchParams({ mode: scope.mode, asOf: scope.asOf, knownAt: known || "" });
  const accountAt = archive?.knownAt || (retrospective ? scope.asOf + "T23:59:59.999999+08:00" : known);
  const portfolio = useMonitorSnapshot<CockpitPortfolio>(
    accountAt && !ref
      ? "/api/cockpit/portfolio?" +
          new URLSearchParams({ mode: scope.mode, asOf: scope.asOf, knownAt: accountAt })
      : null,
    false,
  );
  if (scope.snapshot) params.set("snapshotId", scope.snapshot);
  const observation = useMonitorSnapshot<Observation>(
    known ? "/api/market-monitor/stocks/" + encodeURIComponent(symbol) + "/observation?" + params : null,
    false,
  );
  const book = archive?.portfolio ?? portfolio.data,
    obs = observation.data;
  const original = { mode: scope.mode, asOf: scope.asOf, snapshot: ref };
  const supplementHref = () =>
    stockCockpitHref(
      {
        mode: scope.mode,
        asOf: scope.asOf,
        knownAt: new Date().toISOString(),
        sourceSnapshot: ref,
      },
      symbol,
    );
  const header = (
    <section className="paper monitor-panel">
      <a href={stockCockpitHref(retrospective ? original : scope)}>返回全市场</a>
      <h2>
        {symbol} · {scope.snapshot ? "冻结快照" : retrospective ? "事后补采行情" : "历史观察"}
      </h2>
      <p>
        {scope.mode === "offline" ? "离线演练" : "正式账户"} · 观察日 {scope.asOf}
        {known && " · 知识截止 " + momentText(known) + "（上海）"}
      </p>
      {ref && (
        <p className="monitor-digest">
          {scope.snapshot ? "驾驶舱快照 " : "账户记录取自原快照 "}
          {ref}
        </p>
      )}
      <nav className="monitor-links" aria-label="切换个股观察时点">
        {scope.asOf < shanghaiToday() && !retrospective && known && (
          <a
            href={supplementHref()}
            onClick={(e) => {
              if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                window.location.hash = supplementHref();
              }
            }}
          >
            查看截至现在的补采行情
          </a>
        )}
        {retrospective && (
          <a href={stockCockpitHref(original, symbol)}>{ref ? "返回原冻结快照" : "返回交易日当时"}</a>
        )}
        <a href={stockCockpitHref({ mode: scope.mode }, symbol)}>进入当前个股驾驶舱</a>
      </nav>
    </section>
  );
  if (mismatch)
    return (
      <>
        {header}
        <p role="alert">快照与所选账户、日期或知识时点不符。</p>
      </>
    );
  if (!known || (ref && !archive))
    return (
      <>
        {header}
        {archived.error ? (
          <p role="alert">
            {archived.error}{" "}
            <button type="button" onClick={archived.refresh}>
              重试
            </button>
          </p>
        ) : (
          <p role="status">正在读取驾驶舱快照…</p>
        )}
      </>
    );
  return (
    <>
      {header}
      {book ? (
        book.mode === scope.mode && book.asOf === scope.asOf && sameInstant(book.knownAt, accountAt) ? (
          <ReadOnlyStockFacts symbol={symbol} portfolio={book} frozen={Boolean(ref)} />
        ) : (
          <p role="alert">账户记录的知识时点或范围不符。</p>
        )
      ) : portfolio.error ? (
        <p role="alert">
          {portfolio.error}{" "}
          <button type="button" onClick={portfolio.refresh}>
            重试账户记录
          </button>
        </p>
      ) : (
        <p role="status">正在读取当时的账户记录…</p>
      )}
      {obs ? (
        obs.symbol === symbol &&
        obs.mode === scope.mode &&
        obs.asOf === scope.asOf &&
        sameInstant(obs.knownAt, known) &&
        obs.snapshotId === (scope.snapshot || null) ? (
          <StockObservation data={obs} />
        ) : (
          <p role="alert">个股行情观察范围与所选时点不符。</p>
        )
      ) : observation.error ? (
        <p role="alert">
          {observation.error}{" "}
          <button type="button" onClick={observation.refresh}>
            重试个股行情
          </button>
        </p>
      ) : (
        <p role="status">正在读取当时可见的行情与框架资料…</p>
      )}
    </>
  );
}

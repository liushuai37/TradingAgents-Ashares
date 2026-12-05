import { ArrowRightOutlined, MonitorOutlined } from "@ant-design/icons";
import { type FormEvent, lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { addDays } from "../../src/contracts/dates";
import { DailyCollectionMonitor } from "./DailyCollectionMonitor";
import { Cockpit } from "./cockpit/Cockpit";
import { stockCockpitHref, type StockScope, stockScope } from "./cockpit/stock-route";
import { MinuteResearch } from "./frameworks/MinuteResearch";
import { AutomaticResearch } from "./frameworks/AutomaticResearch";
import { parseRecovery } from "./frameworks/minute-route";
import { StockFrameworkInstances } from "./frameworks/StockFrameworkInstances";
import { StockFrameworkPanel } from "./frameworks/StockFrameworkPanel";
import { historyLocation } from "./history-query";
import { IcbcExperiment } from "./IcbcExperiment";
import { InstrumentPicker } from "./InstrumentPicker";
import { instrumentPagePath, lookupInstrument, manualSymbol, readDirectory } from "./instrument-search";
import { lastSymbol, rememberSymbol } from "./instrument-selection";
import { sessionHref } from "./session-data";
import { riskHref } from "./risk-data";
import { datasetHref, request } from "./task-data";
import "./market-monitor.css";

const icbc = "601398.SH";
const HistoricalStock = lazy(() => import("./cockpit/HistoricalStock"));
const subscribeScope = (handle: () => void) => {
  window.addEventListener("cockpit-scope", handle);
  return () => window.removeEventListener("cockpit-scope", handle);
};

type Experiment = {
  symbol: string;
  snapshotId: string;
  asOf: string;
  ruleVersion: string;
  morphologyVersion: string;
  viewerUrl: string;
};

function CollectionDetails() {
  const [open, setOpen] = useState(false);
  return (
    <details className="paper monitor-panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>日终采集监控</summary>
      {open && <DailyCollectionMonitor />}
    </details>
  );
}

function StockChoice({ current, scope }: { current: string; scope: StockScope }) {
  const [value, setValue] = useState(current || lastSymbol("stock") || "");
  function open(event: FormEvent) {
    event.preventDefault();
    if (!value) return;
    rememberSymbol("stock", value);
    window.location.hash = stockCockpitHref(scope, value);
  }
  return (
    <form className="monitor-picker" onSubmit={open}>
      <InstrumentPicker
        id="monitor-stock"
        kind="stock"
        label="按名称、拼音或代码查找 A 股"
        value={value}
        onChange={setValue}
        required
      />
      <button className="primary" type="submit" disabled={!value}>
        进入个股 <ArrowRightOutlined />
      </button>
    </form>
  );
}

function Experiments({ symbol, scope }: { symbol?: string; scope: StockScope }) {
  const [items, setItems] = useState<Experiment[]>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const scope = symbol ? `/stocks/${encodeURIComponent(symbol)}` : "";
    setItems(undefined);
    setError("");
    request<{ experiments: Experiment[] }>(`/api/market-monitor${scope}/experiments`, {
      signal: controller.signal,
      cache: attempt ? "reload" : "no-store",
    })
      .then(({ experiments }) => {
        if (!controller.signal.aborted) setItems(experiments);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "实验库读取失败");
      });
    return () => controller.abort();
  }, [symbol, attempt]);

  return (
    <section className="paper monitor-panel">
      <h2>{symbol ? "历史结构回放" : "已发布的行情实验"}</h2>
      {!symbol && (
        <p className="monitor-baseline">
          <a href={stockCockpitHref(scope, icbc)}>
            查看工商银行上市以来的实验报告 <ArrowRightOutlined />
          </a>
        </p>
      )}
      {error ? (
        <p role="alert" className="error-note">
          {error}{" "}
          <button type="button" onClick={() => setAttempt(attempt + 1)}>
            重试
          </button>
        </p>
      ) : !items ? (
        <p role="status">正在读取实验目录…</p>
      ) : items.length === 0 ? (
        <p className="muted">{symbol ? "这只股票暂无已导入的回放数据。" : "当前尚无已导入的回放数据。"}</p>
      ) : (
        <ul className="monitor-runs">
          {items.map((run) => (
            <li key={run.viewerUrl}>
              <div>
                {symbol ? (
                  <strong>观察截止 {run.asOf}</strong>
                ) : (
                  <a href={stockCockpitHref(scope, run.symbol)}>
                    {run.symbol === icbc ? "工商银行 · " : ""}
                    {run.symbol}
                  </a>
                )}
                <small>
                  {!symbol && `${run.asOf} · `}
                  {run.ruleVersion} · {run.morphologyVersion}
                </small>
                <small title={run.snapshotId}>快照 {run.snapshotId.slice(0, 12)}</small>
              </div>
              <a className="plain-button" href={run.viewerUrl}>
                打开行情回放 <ArrowRightOutlined />
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function StockWorkspace({ symbol, scope }: { symbol: string; scope: StockScope }) {
  const [name, setName] = useState(
    lookupInstrument("stock", symbol)?.name ?? (symbol === icbc ? "工商银行" : ""),
  );
  useEffect(() => {
    if (name) return;
    const controller = new AbortController();
    readDirectory(instrumentPagePath("stock", symbol, 0), controller.signal).then((result) => {
      if (controller.signal.aborted || !result || !("page" in result)) return;
      setName(result.page.items.find((item) => item.symbol === symbol)?.name ?? "");
    });
    return () => controller.abort();
  }, [name, symbol]);
  const asOf = scope.asOf;
  return (
    <>
      <section className="paper monitor-panel">
        <a className="text-action" href={stockCockpitHref(scope)}>
          返回全市场
        </a>
        <h2>{name ? `${name} · ${symbol}` : symbol}</h2>
        <nav className="monitor-links" aria-label="个股研究">
          <a href={`${datasetHref({ dataset: "daily", symbol, asOf, from: addDays(asOf, -29) })}&run=1`}>
            近 30 天日 K 线
          </a>
          <a href={`#${new URLSearchParams({ view: "comparison", mode: "tushare", symbol })}`}>
            对比行业与市场
          </a>
          <a href={historyLocation({ symbol, status: "", page: 1 })}>研究记录</a>
          <a href={sessionHref({ symbol })}>该股研究会话</a>
          <a href={riskHref({ mode: scope.mode, symbol, strategy: "" }, stockCockpitHref(scope, symbol))}>
            该股持仓风控
          </a>
          <a
            href={riskHref(
              { mode: scope.mode, symbol, strategy: "" },
              stockCockpitHref(scope, symbol),
              "announcements",
            )}
          >
            持仓重大公告
          </a>
        </nav>
      </section>
      <StockFrameworkInstances symbol={symbol} />
      <AutomaticResearch symbol={symbol} initialMode={scope.mode} />
      <StockFrameworkPanel symbol={symbol} />
      <MinuteResearch
        symbol={symbol}
        initial={parseRecovery(typeof window === "undefined" ? "" : window.location.hash, symbol)}
      />
      <Experiments symbol={symbol} scope={scope} />
      {symbol === icbc && <IcbcExperiment />}
    </>
  );
}

export default function MarketMonitor({ stock }: { stock: string | null }) {
  const symbol = manualSymbol("stock", stock ?? "");
  const hash = useSyncExternalStore(
    subscribeScope,
    () => window.location.hash,
    () => "",
  );
  const scope = stockScope(hash);
  if (scope.error)
    return (
      <section className="paper monitor-panel">
        <p role="alert">{scope.error}</p>
        <a href="#view=monitor">返回全市场</a>
      </section>
    );
  return (
    <div className="monitor-page">
      <header className="page-title">
        <span className="tile-icon">
          <MonitorOutlined />
        </span>
        <h1>全市场监控驾驶舱</h1>
      </header>
      <section className="paper monitor-panel" aria-label="选择股票">
        <StockChoice current={symbol} scope={scope} />
      </section>
      {symbol ? (
        scope.bounded ? (
          <Suspense fallback={<p role="status">正在打开个股历史观察…</p>}>
            <HistoricalStock key={hash} symbol={symbol} scope={scope} />
          </Suspense>
        ) : (
          <StockWorkspace key={symbol} symbol={symbol} scope={scope} />
        )
      ) : (
        <>
          {stock && (
            <p className="error-note" role="alert">
              股票代码无效，请从证券目录选择股票。
            </p>
          )}
          <Cockpit hash={hash} />
          {!scope.bounded && (
            <section className="paper monitor-panel">
              <h2>市场研究</h2>
              <nav className="monitor-links" aria-label="市场研究">
                <a href="#view=breadth&mode=tushare">
                  市场广度 <ArrowRightOutlined />
                </a>
                <a href="#view=rotation&mode=tushare">
                  行业轮动 <ArrowRightOutlined />
                </a>
              </nav>
            </section>
          )}
          {!scope.bounded && <CollectionDetails />}
          {!scope.bounded && <Experiments scope={scope} />}
        </>
      )}
    </div>
  );
}

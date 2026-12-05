import { useEffect, useState } from "react";
import { publishCockpitUrl } from "./stock-route";
import { isCalendarDate } from "../../../src/contracts/dates";
import { shanghaiToday } from "../dataset-query";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { CockpitSnapshots, type FrozenCockpit } from "./CockpitSnapshots";
import { MarketPanels } from "./MarketPanels";
import { PortfolioPanels } from "./PortfolioPanels";
import {
  type AccountMode,
  type MarketOverview,
  type CockpitPortfolio,
  initialScope,
  livePaths,
  momentText,
} from "./cockpit-data";
import "./cockpit.css";

function Loading({ title, error, onRetry }: { title: string; error?: string; onRetry: () => void }) {
  return (
    <section className="paper monitor-panel cp-panel">
      <h2>{title}</h2>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={onRetry}>
            重试
          </button>
        </p>
      ) : (
        <p role="status">正在读取{title}…</p>
      )}
    </section>
  );
}
export function Cockpit({ hash = "" }: { hash?: string }) {
  const [initial] = useState(() => initialScope(hash));
  const [mode, setMode] = useState<AccountMode>(initial.mode);
  const [day, setDay] = useState(initial.asOf);
  const [cutoff, setCutoff] = useState(new URLSearchParams(hash.slice(1)).get("knownAt") ?? "");
  const [awaitingArchive, setAwaitingArchive] = useState(!!initial.snapshot);
  const [frozen, setFrozen] = useState<FrozenCockpit | null>(null);
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  useEffect(() => {
    function change() {
      setVisible(!document.hidden);
    }
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  const live = !frozen && !awaitingArchive;
  const today = shanghaiToday();
  const paths = livePaths(mode, day, today, cutoff);
  const poll = live && visible && day === today && !cutoff;
  const market = useMonitorSnapshot<MarketOverview>(live ? paths.market : null, poll);
  const portfolio = useMonitorSnapshot<CockpitPortfolio>(live ? paths.portfolio : null, poll);
  const mkt = frozen ? frozen.market : live ? market.data : undefined;
  const account = frozen ? frozen.portfolio : live ? portfolio.data : undefined;
  const [initialId, setInitialId] = useState(initial.snapshot);
  function scope(nextMode: AccountMode, nextDay: string) {
    if (!isCalendarDate(nextDay) || nextDay > today) return;
    setMode(nextMode);
    setDay(nextDay);
    setCutoff("");
    setInitialId(undefined);
    setFrozen(null);
    setAwaitingArchive(false);
    const h = new URLSearchParams({ view: "monitor", mode: nextMode, asOf: nextDay });
    publishCockpitUrl("#" + h);
  }
  function open(archive: FrozenCockpit | null) {
    setAwaitingArchive(false);
    setFrozen(archive);
    if (!archive) {
      setInitialId(undefined);
      setCutoff("");
    }
    if (archive) {
      setMode(archive.mode);
      setDay(archive.asOf);
    }
  }
  return (
    <div className="cp-dashboard">
      <section className="paper monitor-panel cp-panel">
        <div className="cp-controls">
          <label>
            资金账户{" "}
            <select value={mode} onChange={(e) => scope(e.target.value as AccountMode, day)}>
              <option value="tushare">正式账户</option>
              <option value="offline">离线演练</option>
            </select>
          </label>
          <label>
            观察日期{" "}
            <input type="date" value={day} max={today} onChange={(e) => scope(mode, e.target.value)} />
          </label>
          {live && (
            <button
              type="button"
              onClick={() => {
                market.refresh();
                portfolio.refresh();
              }}
              disabled={market.loading || portfolio.loading}
            >
              刷新数据
            </button>
          )}
          <small>
            {frozen
              ? "冻结于 " + momentText(frozen.capturedAt)
              : awaitingArchive
                ? "正在打开历史快照"
                : cutoff ? "知识截止 " + momentText(cutoff) + "（上海）" : day === today
                  ? "今日观察 · 上海时间"
                  : "历史观察 · 当日上海时间日终截止"}
          </small>
        </div>
        <CockpitSnapshots
          mode={mode}
          asOf={day}
          knownAt={paths.knownAt}
          initialId={initialId}
          onOpen={open}
        />
      </section>
      {live && market.error && mkt && (
        <p className="error-note" role="alert">
          市场刷新失败，保留上次读取结果。{market.error}
        </p>
      )}
      {mkt ? (
        <MarketPanels data={mkt} />
      ) : live ? (
        <Loading title="市场行情" error={market.error} onRetry={market.refresh} />
      ) : null}
      {live && day < today && <LaterMarket key={day} day={day} />}
      {live && portfolio.error && account && (
        <p className="error-note" role="alert">
          资产刷新失败，保留上次读取结果。{portfolio.error}
        </p>
      )}
      {account ? (
        <PortfolioPanels
          key={mode + day + (frozen?.id ?? "live")}
          data={account}
          editable={live && day === today && !cutoff}
          snapshotId={frozen?.id}
          onChange={portfolio.refresh}
        />
      ) : live ? (
        <Loading title="资产与研究" error={portfolio.error} onRetry={portfolio.refresh} />
      ) : null}
    </div>
  );
}

function LaterMarket({ day }: { day: string }) {
  const [at, setAt] = useState("");
  const path = at
    ? "/api/market-monitor/cockpit/market?" + new URLSearchParams({ tradeDate: day, knownAt: at })
    : null;
  const view = useMonitorSnapshot<MarketOverview>(path, false);
  return (
    <details
      className="paper monitor-panel cp-later"
      onToggle={(e) => {
        if (e.target === e.currentTarget) setAt(e.currentTarget.open ? new Date().toISOString() : "");
      }}
    >
      <summary>查看截至现在的补采行情</summary>
      {at && (
        <>
          <p>
            事后核对 {day} 的市场行情，知识截止 {momentText(at)}
            （上海时间）。保存驾驶舱快照及发起研究仍使用当日可见数据。
          </p>
          {view.error && (
            <p role="alert">
              {view.error}{" "}
              <button type="button" onClick={view.refresh}>
                重试
              </button>
            </p>
          )}
          {view.loading && !view.data && <p role="status">正在读取已补采的历史行情…</p>}
          {view.data &&
            (view.data.tradeDate === day &&
            new Date(view.data.knownAt).valueOf() === new Date(at).valueOf() ? (
              <MarketPanels data={view.data} />
            ) : (
              <p role="alert">返回行情的观察日或知识截止时间不符。</p>
            ))}
        </>
      )}
    </details>
  );
}

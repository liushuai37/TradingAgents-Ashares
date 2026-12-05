import { useState } from "react";
import { InstrumentPicker } from "../InstrumentPicker";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { frameworkHref, priceFrameworkId, type FrameworkViewProps } from "./framework-route";
import { ReadPriceObservation, type PriceIdentity } from "./PriceObservation";

type State = PriceIdentity & { t0: string; firstObservation?: string; lastObservation?: string };
function Selected({ item, props }: { item: State; props: FrameworkViewProps }) {
  const day = props.asOf || item.lastObservation || item.asOf;
  const [input, setInput] = useState(day);
  const path = "/api/research/frameworks/" + priceFrameworkId + "/states/" + encodeURIComponent(item.stateId);
  function show(day: string) {
    if (props.onSelect) props.onSelect(item.stateId, day);
    else
      window.location.hash = frameworkHref({
        framework: priceFrameworkId,
        state: item.stateId,
        symbol: props.symbol,
        asOf: day,
      });
  }
  return (
    <div className="framework-details">
      <form
        className="framework-filter"
        onSubmit={(e) => {
          e.preventDefault();
          show(input);
        }}
      >
        <label>
          历史观察日{" "}
          <input
            type="date"
            required
            min={item.firstObservation ?? item.t0}
            max={item.lastObservation ?? item.asOf}
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
        </label>
        <button type="submit">按观察日回放</button>
      </form>
      <ReadPriceObservation
        path={
          path + (props.asOf ? "/replay" : "") + "?" + new URLSearchParams({ asOf: day, projection: "full" })
        }
        identity={{
          symbol: item.symbol,
          stateId: item.stateId,
          asOf: day,
          ruleVersion: item.ruleVersion,
          dataVersion: item.dataVersion,
        }}
      />
    </div>
  );
}
export default function PriceEvidenceView(props: FrameworkViewProps) {
  const [draft, setDraft] = useState(props.symbol);
  const path = "/api/research/frameworks/" + priceFrameworkId + "/states";
  const list = useMonitorSnapshot<{ states: State[] }>(
    path + (props.symbol ? "?" + new URLSearchParams({ symbol: props.symbol }) : ""),
    false,
  );
  const selected = list.data?.states.find((s) => s.stateId === props.state);
  return (
    <section className="paper monitor-panel">
      <h2>已发布的日线行情证据</h2>
      {!props.onSelect && (
        <form
          className="framework-filter"
          onSubmit={(e) => {
            e.preventDefault();
            window.location.hash = frameworkHref({ framework: priceFrameworkId, symbol: draft });
          }}
        >
          <InstrumentPicker
            kind="stock"
            id="price-evidence-stock"
            label="筛选股票"
            value={draft}
            onChange={setDraft}
          />
          <button disabled={!draft}>查询</button>
          {props.symbol && <a href={frameworkHref({ framework: priceFrameworkId })}>全部股票</a>}
        </form>
      )}
      {list.error && (
        <p role="alert">
          {list.error} <button onClick={list.refresh}>重新读取</button>
        </p>
      )}
      {!list.data && !list.error && <p role="status">正在读取行情状态…</p>}
      {list.data && !list.data.states.length && <p>当前范围没有已发布的日线行情证据。</p>}
      {list.data && (
        <ul className="monitor-runs">
          {list.data.states.map((s) => (
            <li key={s.stateId}>
              <div>
                <strong>{s.symbol}</strong>
                <small>
                  {s.t0} 至 {s.asOf} · {s.ruleVersion}
                </small>
              </div>
              {props.onSelect ? (
                <button type="button" onClick={() => props.onSelect?.(s.stateId, "")}>
                  查看日线证据
                </button>
              ) : (
                <a
                  href={frameworkHref({
                    framework: priceFrameworkId,
                    symbol: props.symbol,
                    state: s.stateId,
                  })}
                >
                  查看日线证据
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {selected && <Selected key={selected.stateId + props.asOf} item={selected} props={props} />}
      {props.state && list.data && !selected && <p role="alert">此股票未发布所选状态。</p>}
    </section>
  );
}

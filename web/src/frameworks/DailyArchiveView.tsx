import { type ComponentType, useState } from "react";
import { InstrumentPicker } from "../InstrumentPicker";
import { momentText } from "../cockpit/cockpit-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { frameworkHref, type FrameworkViewProps } from "./framework-route";
import type { PriceIdentity } from "./PriceObservation";

export type DailyObservationProps = { path: string; statePath?: string; identity: PriceIdentity };
type DailyViewProps = FrameworkViewProps & {
  subject: string;
  action: string;
  Detail: ComponentType<DailyObservationProps>;
};

type State = PriceIdentity & {
  t0: string;
  variant?: string;
  firstObservation?: string;
  lastObservation?: string;
  availableAt?: string;
  source?: string;
};
function Selected({ item, props }: { item: State; props: DailyViewProps }) {
  const day = props.asOf || item.lastObservation || item.asOf;
  const [input, setInput] = useState(day);
  const path =
    "/api/research/frameworks/" + props.framework.id + "/states/" + encodeURIComponent(item.stateId);
  function show(day: string) {
    if (props.onSelect) props.onSelect(item.stateId, day);
    else
      window.location.hash = frameworkHref({
        framework: props.framework.id,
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
      <props.Detail
        statePath={path}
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
export function DailyArchiveView(props: DailyViewProps) {
  const [draft, setDraft] = useState(props.symbol);
  const path = "/api/research/frameworks/" + props.framework.id + "/states";
  const list = useMonitorSnapshot<{ states: State[] }>(
    path + (props.symbol ? "?" + new URLSearchParams({ symbol: props.symbol }) : ""),
    false,
  );
  const selected = list.data?.states.find((s) => s.stateId === props.state);
  return (
    <section className="paper monitor-panel">
      <h2>已发布的{props.subject}</h2>
      {!props.onSelect && (
        <form
          className="framework-filter"
          onSubmit={(e) => {
            e.preventDefault();
            window.location.hash = frameworkHref({ framework: props.framework.id, symbol: draft });
          }}
        >
          <InstrumentPicker
            kind="stock"
            id={props.framework.id + "-stock"}
            label="筛选股票"
            value={draft}
            onChange={setDraft}
          />
          <button disabled={!draft}>查询</button>
          {props.symbol && <a href={frameworkHref({ framework: props.framework.id })}>全部股票</a>}
        </form>
      )}
      {list.error && (
        <p role="alert">
          {list.error} <button onClick={list.refresh}>重新读取</button>
        </p>
      )}
      {!list.data && !list.error && <p role="status">正在读取行情状态…</p>}
      {list.data && !list.data.states.length && (
        <p>
          {props.framework.id === "dragon-tiger"
            ? "当前范围暂无冻结的龙虎榜回执，上榜情况未知。"
            : `当前范围没有已发布的${props.subject}。`}
        </p>
      )}
      {list.data && (
        <ul className="monitor-runs">
          {list.data.states.map((s) => (
            <li key={s.stateId}>
              <div>
                <strong>{s.symbol}</strong>
                <small>
                  {s.variant && props.framework.id === "turtle" && s.variant + " 日 · "}
                  {s.t0} 至 {s.asOf} · {s.ruleVersion}
                  {props.framework.id === "dragon-tiger" && (
                    <>
                      {" "}
                      · {s.source} · 可见于 {momentText(s.availableAt)} · 版本 {s.dataVersion.slice(0, 12)}
                    </>
                  )}
                </small>
              </div>
              {props.onSelect ? (
                <button type="button" onClick={() => props.onSelect?.(s.stateId, "")}>
                  {props.action}
                </button>
              ) : (
                <a
                  href={frameworkHref({
                    framework: props.framework.id,
                    symbol: props.symbol || s.symbol,
                    state: s.stateId,
                  })}
                >
                  {props.action}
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

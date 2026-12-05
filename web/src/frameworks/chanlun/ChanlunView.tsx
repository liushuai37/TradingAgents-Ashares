import { type FormEvent, useState } from "react";
import { InstrumentPicker } from "../../InstrumentPicker";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";
import { type FrameworkViewProps, frameworkHref } from "../framework-route";
import { ChanlunAudit } from "./ChanlunAudit";
import { type ChanlunSnapshot, ObservationDetail, SnapshotFacts } from "./Observation";

export { type ChanlunSnapshot, SnapshotFacts } from "./Observation";

export type ChanlunState = {
  stateId: string;
  runId: string;
  symbol: string;
  variant: string;
  t0: string;
  asOf: string;
  ruleVersion: string;
  dataVersion: string;
  operations: string[];
  firstObservation: string | null;
  lastObservation: string | null;
};

export function viewerLink(state: ChanlunState, snapshot: ChanlunSnapshot) {
  const expectedPath = `/api/market-monitor/stocks/${encodeURIComponent(state.symbol)}/experiments/${encodeURIComponent(state.runId)}/viewer/`;
  if (!snapshot.viewerUrl) return null;
  const [path, search] = snapshot.viewerUrl.split("?");
  const params = new URLSearchParams(search);
  return path === expectedPath &&
    params.get("variant") === state.variant &&
    (params.get("day") === snapshot.asOf || (!params.has("day") && snapshot.asOf === state.asOf))
    ? snapshot.viewerUrl
    : null;
}

function Snapshot({ item, selection }: { item: ChanlunState; selection: FrameworkViewProps }) {
  const { framework, symbol, asOf } = selection;
  const [day, setDay] = useState(asOf || item.lastObservation || item.asOf);
  const path = `/api/research/frameworks/${encodeURIComponent(framework.id)}/states/${encodeURIComponent(item.stateId)}`;
  const { data, error, refresh } = useMonitorSnapshot<ChanlunSnapshot>(
    `${path}?${new URLSearchParams({ asOf: asOf || item.asOf })}`,
    false,
  );
  const base = { framework: framework.id, state: item.stateId, symbol };
  const href = data && viewerLink(item, data);
  return (
    <div className="framework-details">
      <h3>
        {item.symbol} · {item.variant} 组快照
      </h3>
      <p>
        计算起点 {item.t0} · 规则 {item.ruleVersion}
      </p>
      <details>
        <summary>快照版本</summary>
        <p>
          数据版本 <code>{item.dataVersion}</code>
        </p>
        <p>
          状态编号 <code>{item.stateId}</code>
        </p>
      </details>
      {item.operations.includes("replay") && (
        <form
          className="framework-filter"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (selection.onSelect) selection.onSelect(item.stateId, day);
            else window.location.hash = frameworkHref({ ...base, asOf: day });
          }}
        >
          <label>
            历史观察日（T1）{" "}
            <input
              type="date"
              value={day}
              min={item.firstObservation ?? undefined}
              max={item.lastObservation ?? undefined}
              required
              onChange={(e) => setDay(e.target.value)}
            />
          </label>
          <button className="plain-button" type="submit">
            读取观察日
          </button>
          {asOf &&
            (selection.onSelect ? (
              <button type="button" onClick={() => selection.onSelect?.(item.stateId, "")}>
                返回期末快照
              </button>
            ) : (
              <a href={frameworkHref(base)}>返回期末快照</a>
            ))}
        </form>
      )}
      {error && (
        <p className="error-note" role="alert">
          {error}{" "}
          <button type="button" onClick={refresh}>
            重新读取
          </button>
        </p>
      )}
      {!error && !data && <p role="status">正在读取结构快照…</p>}
      {data && (
        <>
          <h4>截至 {data.asOf} 的结构数量</h4>
          <SnapshotFacts snapshot={data} />
          <ObservationDetail
            path={`${path}?${new URLSearchParams({ asOf: data.asOf, projection: "full" })}`}
            identity={{
              stateId: item.stateId,
              symbol: item.symbol,
              ruleVersion: item.ruleVersion,
              dataVersion: item.dataVersion,
              asOf: data.asOf,
            }}
          />
          {item.operations.includes("audit") && (
            <ChanlunAudit
              path={`${path}/audit?${new URLSearchParams({ asOf: data.asOf, limit: "3" })}`}
              stateId={item.stateId}
              asOf={data.asOf}
            />
          )}
          {href && (
            <p>
              <a className="plain-button" href={href}>
                打开该观察日的结构图
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}

export default function ChanlunView(props: FrameworkViewProps) {
  const { framework, symbol, state, asOf } = props;
  const [draft, setDraft] = useState(symbol);
  const path = `/api/research/frameworks/${encodeURIComponent(framework.id)}/states`;
  const query = symbol ? `?${new URLSearchParams({ symbol })}` : "";
  const { data, error, refresh } = useMonitorSnapshot<{ states: ChanlunState[] }>(path + query, false);
  const selected = data?.states.find((item) => item.stateId === state);
  return (
    <section className="paper monitor-panel">
      <h2>已发布的缠论状态</h2>
      {!props.onSelect && (
        <form
          className="framework-filter"
          onSubmit={(e) => {
            e.preventDefault();
            window.location.hash = frameworkHref({ framework: framework.id, symbol: draft });
          }}
        >
          <InstrumentPicker
            kind="stock"
            id="framework-stock"
            label="筛选股票"
            value={draft}
            onChange={setDraft}
          />
          <button className="plain-button" type="submit" disabled={!draft}>
            查询
          </button>
          {symbol && <a href={frameworkHref({ framework: framework.id })}>全部股票</a>}
        </form>
      )}
      {error && (
        <p role="alert" className="error-note">
          {error}{" "}
          <button type="button" onClick={refresh}>
            重新读取
          </button>
        </p>
      )}
      {!error && !data && <p role="status">正在读取已发布状态…</p>}
      {data &&
        (data.states.length ? (
          <section className="collection-table-scroll" aria-label="已发布状态表">
            <table className="collection-table framework-state-list">
              <thead>
                <tr>
                  {["股票", "组别", "计算起点（T0）", "观察截止", "规则版本", "结构快照"].map((x) => (
                    <th key={x} scope="col">
                      {x}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.states.map((item) => (
                  <tr key={item.stateId}>
                    <th scope="row">{item.symbol}</th>
                    <td>{item.variant}</td>
                    <td>{item.t0}</td>
                    <td>{item.asOf}</td>
                    <td>{item.ruleVersion}</td>
                    <td>
                      {props.onSelect ? (
                        <button
                          className="plain-button"
                          type="button"
                          aria-current={state === item.stateId ? "true" : undefined}
                          onClick={() => props.onSelect?.(item.stateId, "")}
                        >
                          查看快照
                        </button>
                      ) : (
                        <a
                          aria-current={state === item.stateId ? "true" : undefined}
                          aria-label={`查看 ${item.symbol} ${item.variant} 组 ${item.asOf} 的结构快照`}
                          href={frameworkHref({ framework: framework.id, symbol, state: item.stateId })}
                        >
                          查看快照
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : (
          <p>暂无{symbol ? ` ${symbol} 的` : "已发布的"}结构状态。</p>
        ))}
      {data && state && !selected && <p role="alert">当前范围内没有此状态记录。</p>}
      {selected && <Snapshot key={selected.stateId + asOf} item={selected} selection={props} />}
    </section>
  );
}

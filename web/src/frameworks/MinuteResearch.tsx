import { useState } from "react";
import { shanghaiToday } from "../dataset-query";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { MinuteRecovery } from "./MinuteRecovery";
import type { RecoveryLink } from "./minute-route";

const layerNames: Record<string, string> = {
  sourceMinutes: "原始分钟",
  merged: "合并 K 线",
  fractals: "分型",
  strokes: "笔",
  segments: "线段",
  centers: "线段级中枢",
  moves: "线段级走势",
  strokeCenters: "笔级中枢",
  strokeMoves: "笔级走势",
};
const coverageNames: Record<string, string> = {
  observed: "已有观测",
  observed_only: "仅已观测分钟",
  unpublished: "尚未发布",
  gap: "修订记录有缺口",
  empty: "该版无分钟记录",
};
const operationNames: Record<string, string> = { added: "新增", removed: "撤回", revised: "修订" };
type Minute = { minuteEndAt: string; releaseId: number; source: string; high: string; low: string };
export type MinuteState = {
  stateId: string;
  symbol: string;
  tradeDate: string;
  dataVersion: string;
  generation: number;
  ruleVersion: string;
  coverage: { status: string; dayState?: string };
  status: string;
  barCount: number;
  counts: Record<string, number>;
  sourceMinutes: Minute[];
  availableAt?: string;
  consumedAt?: string;
  gap?: unknown;
  internalMissingSlotCount?: number;
  continuity?: { from: string; to: string; bars: number }[];
  issues?: unknown[];
};
type Event = {
  seq: number;
  layer: string;
  objectId: string;
  operation: string;
  beforeStatus?: string | null;
  afterStatus?: string | null;
  dataVersion: string;
  causeMinutes?: unknown[];
};
type Page = { stateId: string; events: Event[]; nextAfter: number | null };
const tradingTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
function time(value: string) {
  return tradingTime.format(new Date(value));
}
export function MinuteFacts({ state }: { state: MinuteState }) {
  return (
    <div className="framework-details">
      <h4>
        {state.tradeDate} · {coverageNames[state.status] ?? state.status}
      </h4>
      <p>
        {state.barCount} 根已观测分钟 · 覆盖 {coverageNames[state.coverage.status] ?? state.coverage.status}
        {state.coverage.dayState && ` · 日状态 ${state.coverage.dayState}`}
      </p>
      {state.status === "gap" && <p role="alert">修订未衔接，下列数据为缺口前最后记录的版本。</p>}
      {state.internalMissingSlotCount != null && (
        <p>首末观测间缺失 {state.internalMissingSlotCount} 个交易分钟；结构按连续时段独立计算。</p>
      )}
      <p>
        版本 <code>{state.dataVersion}</code> · 第 {state.generation} 代 · {state.ruleVersion}
      </p>
      <p>
        源端可见时间 {state.availableAt ?? "未记录"} · 本地读取时间 {state.consumedAt ?? "未记录"}
      </p>
      <dl className="framework-facts">
        {Object.entries(state.counts).map(([id, count]) => (
          <div key={id}>
            <dt>{layerNames[id] ?? id}</dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
      {state.continuity && state.continuity.length > 0 && (
        <details>
          <summary>连续时段（上海时间） · {state.continuity.length} 段</summary>
          <ul>
            {state.continuity.map((span) => (
              <li key={span.from}>
                {time(span.from)} 至 {time(span.to)} · {span.bars} 根
              </li>
            ))}
          </ul>
        </details>
      )}
      {state.sourceMinutes.length > 0 && (
        <details>
          <summary>查看逐分钟来源及发布版本</summary>
          <div className="collection-table-scroll">
            <table className="collection-table">
              <thead>
                <tr>
                  {["上海时间", "最低", "最高", "来源", "发布序号"].map((x) => (
                    <th scope="col" key={x}>
                      {x}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {state.sourceMinutes.map((m) => (
                  <tr key={m.minuteEndAt}>
                    <th scope="row">{time(m.minuteEndAt)}</th>
                    <td>{m.low}</td>
                    <td>{m.high}</td>
                    <td>{m.source}</td>
                    <td>{m.releaseId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {state.gap || state.issues?.length ? (
        <details>
          <summary>缺口与待裁决对象</summary>
          <pre>{JSON.stringify({ gap: state.gap, issues: state.issues }, null, 2)}</pre>
        </details>
      ) : null}
    </div>
  );
}
function MinuteEvents({
  state,
  path,
  onVersion,
}: {
  state: MinuteState;
  path: string;
  onVersion: (generation: number, version: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState([0]);
  const params = new URLSearchParams({
    generation: String(state.generation),
    dataVersion: state.dataVersion,
    after: String(pages.at(-1)),
    limit: "30",
  });
  const { data, error, refresh } = useMonitorSnapshot<Page>(open ? `${path}/events?${params}` : null, false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看该版本的修订记录</summary>
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={refresh}>
            重试
          </button>
        </p>
      )}
      {open && !data && !error && <p role="status">正在读取修订记录…</p>}
      {data &&
        (data.stateId !== state.stateId ? (
          <p role="alert">修订记录与所选版本不一致。</p>
        ) : (
          <>
            {data.events.length ? (
              <ol>
                {data.events.map((row) => (
                  <li key={row.seq}>
                    <details>
                      <summary>
                        #{row.seq} · {layerNames[row.layer] ?? row.layer} ·{" "}
                        {operationNames[row.operation] ?? row.operation}
                      </summary>
                      <p>
                        {row.objectId} · {row.beforeStatus ?? "—"} → {row.afterStatus ?? "—"} ·{" "}
                        {row.dataVersion}
                      </p>
                      <pre>{JSON.stringify(row, null, 2)}</pre>
                      {row.dataVersion !== state.dataVersion && (
                        <button type="button" onClick={() => onVersion(state.generation, row.dataVersion)}>
                          查看此次发布后的结构
                        </button>
                      )}
                    </details>
                  </li>
                ))}
              </ol>
            ) : (
              <p>该页无修订记录。</p>
            )}
            <nav className="framework-filter">
              {pages.length > 1 && (
                <button type="button" onClick={() => setPages(pages.slice(0, -1))}>
                  上一页
                </button>
              )}
              {data.nextAfter != null && (
                <button type="button" onClick={() => setPages([...pages, data.nextAfter!])}>
                  下一页
                </button>
              )}
            </nav>
          </>
        ))}
    </details>
  );
}
function MinuteDay({ symbol, day }: { symbol: string; day: string }) {
  const path = `/api/research/minutes/${encodeURIComponent(symbol)}/${encodeURIComponent(day)}`;
  const [version, setVersion] = useState<{ generation: number; version: string }>();
  const params =
    version && new URLSearchParams({ generation: String(version.generation), dataVersion: version.version });
  const view = useMonitorSnapshot<MinuteState>(params ? path + "?" + params : path, false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function sync(rebuild: boolean) {
    setBusy(true);
    setFailure("");
    try {
      await request(`${path}/sync${rebuild ? "?resnapshot=true" : ""}`, { method: "POST" });
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : "同步失败");
    } finally {
      setBusy(false);
      view.refresh();
    }
  }
  const state = view.data;
  return (
    <>
      <div className="framework-filter">
        {version && (
          <button type="button" onClick={() => setVersion(undefined)}>
            返回本地最新版本
          </button>
        )}
        {!version && (
          <button type="button" disabled={busy} onClick={() => void sync(false)}>
            {busy ? "正在读取共享行情…" : "同步该股票当日共享行情"}
          </button>
        )}
        {(state?.status === "gap" || failure.includes("缺口")) && (
          <button type="button" disabled={busy} onClick={() => void sync(true)}>
            从共享快照重建该日数据
          </button>
        )}
      </div>
      {failure && <p role="alert">{failure}</p>}
      {view.error && (
        <p role="alert">
          {view.error}{" "}
          <button type="button" onClick={view.refresh}>
            重读本地记录
          </button>
        </p>
      )}
      {!state && !view.error && <p role="status">正在读取本地分钟记录…</p>}
      {state &&
        (state.symbol === symbol &&
        state.tradeDate === day &&
        (!version || (state.dataVersion === version.version && state.generation === version.generation)) ? (
          <>
            <MinuteFacts state={state} />
            <MinuteEvents
              key={state.generation + state.stateId}
              state={state}
              path={path}
              onVersion={(generation, version) => setVersion({ generation, version })}
            />
          </>
        ) : (
          <p role="alert">分钟记录与所选股票或日期不一致。</p>
        ))}
    </>
  );
}
export function MinuteResearch({ symbol, initial }: { symbol: string; initial?: RecoveryLink }) {
  const [draft, setDraft] = useState(() => initial?.day ?? shanghaiToday());
  const [open, setOpen] = useState(Boolean(initial));
  const [day, setDay] = useState("");
  return (
    <details className="paper monitor-panel" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>盘中 1 分钟研究</summary>
      <form
        className="framework-filter"
        onSubmit={(e) => {
          e.preventDefault();
          setDay(draft);
        }}
      >
        <label>
          交易日{" "}
          <input
            required
            type="date"
            max={shanghaiToday()}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <button className="plain-button" type="submit">
          读取本地分钟观察
        </button>
      </form>
      {day && <MinuteDay key={symbol + day} symbol={symbol} day={day} />}
      {draft && (
        <MinuteRecovery
          key={symbol + draft}
          symbol={symbol}
          day={draft}
          initial={draft === initial?.day ? initial : undefined}
        />
      )}
    </details>
  );
}

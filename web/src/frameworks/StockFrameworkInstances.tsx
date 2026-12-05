import { useEffect, useState } from "react";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { DailyArchiveStart, type ArchiveReceipt } from "./DailyArchiveStart";
import {
  dragonFrameworkId,
  priceFrameworkId,
  priceFrameworkName,
  sectorFrameworkId,
  turtleFrameworkId,
  type Framework,
} from "./framework-route";

export type FrameworkInstance = {
  instanceId: string;
  symbol: string;
  samplingPeriod: "1d" | "1m" | "disclosure";
  enabled: boolean;
  frameworkId?: string;
  operations?: string[];
  t0?: string;
  stateId?: string;
  variant?: string;
};
type State = {
  stateId: string;
  symbol: string;
  t0: string;
  variant?: string;
  frameworkId: string;
  dataVersion: string;
};
const route = (symbol: string) => "/api/research/framework-instances/" + encodeURIComponent(symbol);
const stock = /^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$/;
export function instanceTitle(item: FrameworkInstance) {
  if (item.frameworkId === dragonFrameworkId) return "龙虎榜 · 披露驱动";
  if (item.frameworkId === sectorFrameworkId) return "板块轮动 · 申万一级行业日线";
  if (item.frameworkId === turtleFrameworkId)
    return `海龟交易 · 日线 · ${item.variant} 日通道 · T0 ${item.t0}`;
  if (item.frameworkId === priceFrameworkId) return `${priceFrameworkName} · 起点 ${item.t0}`;
  if (item.frameworkId && item.frameworkId !== "chanlun")
    return item.frameworkId + " · " + item.samplingPeriod;
  return item.samplingPeriod === "1m"
    ? "缠论 · 1 分钟 · 当日开盘起"
    : `缠论 · 日线 · ${item.variant} 组 · T0 ${item.t0}`;
}

export const canTrigger = (item: FrameworkInstance) =>
  item.operations?.includes("getEvents") ?? (item.frameworkId == null || item.frameworkId === "chanlun");

function useInstances(symbol: string, version = 0) {
  const [state, setState] = useState<{ symbol: string; items: FrameworkInstance[]; error?: string }>();
  useEffect(() => {
    if (!stock.test(symbol)) return;
    const controller = new AbortController();
    request<{ instances: FrameworkInstance[] }>(route(symbol), { signal: controller.signal })
      .then(({ instances }) => {
        if (!controller.signal.aborted) setState({ symbol, items: instances });
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setState({ symbol, items: [], error: e.message });
      });
    return () => controller.abort();
  }, [symbol, version]);
  return state?.symbol === symbol ? state : undefined;
}

export function StockFrameworkInstances({ symbol }: { symbol: string }) {
  return <InstanceEditor key={symbol} symbol={symbol} />;
}

type SyncItem = {
  t0: string;
  source?: string;
  status: "ready" | "failed";
  tradeDate: string | null;
  dataVersion: string | null;
  checkedAt: string | null;
  error: string | null;
  missingSessions?: number;
  conflicts?: number;
};
export function DailySyncStatus({ items, starts }: { items: SyncItem[]; starts: string[] }) {
  return (
    <div className="framework-details">
      {starts.map((t0) => {
        const matches = items.filter((item) => item.t0 === t0);
        if (!matches.length) return <p key={t0}>日终行情同步 · T0 {t0} · 待首次同步</p>;
        return matches.map((v) => (
          <p key={t0 + ":" + (v.source ?? "")}>
            日终行情同步 · T0 {t0} · {v.status === "ready" ? "已就绪" : "同步失败"}
            {v.source && " · " + v.source}
            {v.tradeDate && " · 交易日 " + v.tradeDate}
            {v.checkedAt &&
              " · 检查于 " +
                new Date(v.checkedAt).toLocaleString("zh-CN", {
                  timeZone: "Asia/Shanghai",
                  hour12: false,
                })}
            {v.dataVersion && (
              <>
                {" "}
                · 版本 <code title={v.dataVersion}>{v.dataVersion.slice(0, 12)}</code>
              </>
            )}
            {v.error && <span role="alert"> · {v.error}</span>}
            {Boolean(v.missingSessions) && <> · 行情缺口 {v.missingSessions} 个开市日</>}
            {Boolean(v.conflicts) && <> · 行情冲突 {v.conflicts} 个开市日</>}
          </p>
        ));
      })}
    </div>
  );
}
function TurtleSync({ symbol, starts }: { symbol: string; starts: string[] }) {
  const sync = useMonitorSnapshot<{ items: SyncItem[] }>(route(symbol) + "/daily-sync", true);
  return sync.error ? (
    <p role="alert">
      日终同步状态读取失败 · {sync.error} <button onClick={sync.refresh}>重试</button>
    </p>
  ) : sync.data ? (
    <DailySyncStatus items={sync.data.items} starts={starts} />
  ) : (
    <p role="status">正在读取日终同步状态…</p>
  );
}

function InstanceEditor({ symbol }: { symbol: string }) {
  const [version, refresh] = useState(0);
  const saved = useInstances(symbol, version);
  const [choices, setChoices] = useState<State[]>([]);
  const [archive, setArchive] = useState<ArchiveReceipt | null>(null);
  const [picked, setPicked] = useState("1m");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [rolling, setRolling] = useState<Framework[]>([]);
  const turtleStarts = [
    ...new Set(
      saved?.items
        .filter((i) => i.enabled && i.frameworkId === turtleFrameworkId && i.samplingPeriod === "1d" && i.t0)
        .map((i) => i.t0!),
    ),
  ];
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    request<{ frameworks: Framework[] }>("/api/research/frameworks", options)
      .then(async ({ frameworks }) => {
        const rolling = frameworks.filter((f) =>
          (f.id === dragonFrameworkId && f.samplingPeriods.includes("disclosure")) ||
          (f.id === sectorFrameworkId && f.samplingPeriods.includes("1d")));
        if (!controller.signal.aborted) setRolling(rolling);
        const daily = frameworks.filter((f) => !rolling.includes(f) &&
          f.samplingPeriods.some((p) => ["1d", "daily", "day"].includes(p)));
        const results = await Promise.allSettled(
          daily.map((f) =>
            request<{ states: State[] }>(
              "/api/research/frameworks/" +
                encodeURIComponent(f.id) +
                "/states?" +
                new URLSearchParams({ symbol }),
              options,
            ),
          ),
        );
        if (controller.signal.aborted) return;
        const states = results.flatMap((r, i) =>
          r.status === "fulfilled" ? r.value.states.map((s) => ({ ...s, frameworkId: daily[i]!.id })) : [],
        );
        const failures = results.flatMap((r, i) =>
          r.status === "rejected" ? [daily[i]!.name + "状态读取失败"] : [],
        );
        setError(failures.join("；"));
        if (!controller.signal.aborted) {
          setChoices(states);
          const initialized =
            archive &&
            states.find(
              (s) =>
                s.frameworkId === turtleFrameworkId &&
                s.t0 === archive.t0 &&
                s.variant === "20-10" &&
                s.dataVersion === archive.dataVersion,
            );
          setPicked(initialized?.stateId ?? states[0]?.stateId ?? "1m");
        }
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [symbol, archive]);
  async function save(item?: FrameworkInstance) {
    setSaving(true);
    setError("");
    try {
      const options = item
        ? { enabled: !item.enabled }
        : picked === "1m"
          ? { samplingPeriod: "1m" }
          : rolling.some((f) => f.id === picked)
            ? { frameworkId: picked, samplingPeriod: picked === dragonFrameworkId ? "disclosure" : "1d" }
            : {
                samplingPeriod: "1d",
                stateId: picked,
                frameworkId: choices.find((s) => s.stateId === picked)?.frameworkId,
              };
      await request(route(symbol) + (item ? "/" + item.instanceId : ""), {
        method: item ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
      });
      refresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存框架实例失败");
    } finally {
      setSaving(false);
    }
  }
  const exists = saved?.items.some((i) =>
    picked === "1m"
      ? i.samplingPeriod === "1m"
      : rolling.some((f) => f.id === picked)
        ? i.frameworkId === picked
        : i.stateId === picked,
  );
  return (
    <details className="paper" onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>配置此股研究框架{saved ? `（${saved.items.length}）` : ""}</summary>
      <label>
        计算实例{" "}
        <select value={picked} onChange={(e) => setPicked(e.target.value)}>
          {choices.map((s) => (
            <option key={s.stateId} value={s.stateId}>
              {instanceTitle({ ...s, instanceId: s.stateId, enabled: true, samplingPeriod: "1d" })}
            </option>
          ))}
          <option value="1m">缠论 · 1 分钟 · 当日开盘起</option>
          {rolling.map((f) => <option key={f.id} value={f.id}>
            {f.id === dragonFrameworkId ? "龙虎榜 · 披露驱动" : "板块轮动 · 申万一级行业日线"}
          </option>)}
        </select>
      </label>{" "}
      <button
        type="button"
        disabled={!saved || !!saved.error || exists || saving}
        onClick={() => void save()}
      >
        {exists ? "已添加" : "添加实例"}
      </button>
      {saved?.items.length ? (
        <ul>
          {saved.items.map((i) => (
            <li key={i.instanceId}>
              {instanceTitle(i)} · {i.enabled ? "已启用" : "已停用"}{" "}
              <button type="button" disabled={saving} onClick={() => void save(i)}>
                {i.enabled ? "停用" : "启用"}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {expanded && turtleStarts.length > 0 && <TurtleSync symbol={symbol} starts={turtleStarts} />}
      {expanded && <DailyArchiveStart symbol={symbol} onReady={setArchive} />}
      {(error || saved?.error) && <p role="alert">{error || saved?.error}</p>}
    </details>
  );
}

export function FrameworkSelection({
  symbol,
  ids,
  onChange,
}: {
  symbol: string;
  ids: string[];
  onChange: (ids: string[]) => void;
}) {
  const saved = useInstances(symbol);
  const items = saved?.items.filter((i) => i.enabled) ?? [];
  if (saved?.error) return <p role="status">研究框架配置读取失败 · {saved.error}</p>;
  if (!items.length) return null;
  return (
    <fieldset>
      <legend>本轮使用的框架观察</legend>
      {items.map((item) => (
        <label key={item.instanceId}>
          <input
            type="checkbox"
            checked={ids.includes(item.instanceId)}
            disabled={!ids.includes(item.instanceId) && ids.length >= 8}
            onChange={(e) =>
              onChange(
                e.target.checked ? [...ids, item.instanceId] : ids.filter((id) => id !== item.instanceId),
              )
            }
          />
          {instanceTitle(item)}
        </label>
      ))}
    </fieldset>
  );
}

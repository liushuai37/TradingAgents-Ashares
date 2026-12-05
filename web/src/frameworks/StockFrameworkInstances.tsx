import { useEffect, useState } from "react";
import { request } from "../task-data";
import { priceFrameworkId, priceFrameworkName, type Framework } from "./framework-route";

export type FrameworkInstance = {
  instanceId: string;
  symbol: string;
  samplingPeriod: "1d" | "1m";
  enabled: boolean;
  frameworkId?: string;
  operations?: string[];
  t0?: string;
  stateId?: string;
  variant?: string;
};
type State = { stateId: string; symbol: string; t0: string; variant?: string; frameworkId: string };
const route = (symbol: string) => "/api/research/framework-instances/" + encodeURIComponent(symbol);
const stock = /^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$/;
export const instanceTitle = (item: FrameworkInstance) =>
  item.frameworkId === priceFrameworkId
    ? `${priceFrameworkName} · 起点 ${item.t0}`
    : item.frameworkId && item.frameworkId !== "chanlun"
      ? item.frameworkId + " · " + item.samplingPeriod
      : item.samplingPeriod === "1m"
        ? "缠论 · 1 分钟 · 当日开盘起"
        : `缠论 · 日线 · ${item.variant} 组 · T0 ${item.t0}`;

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

function InstanceEditor({ symbol }: { symbol: string }) {
  const [version, refresh] = useState(0);
  const saved = useInstances(symbol, version);
  const [choices, setChoices] = useState<State[]>([]);
  const [picked, setPicked] = useState("1m");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    request<{ frameworks: Framework[] }>("/api/research/frameworks", options)
      .then(async ({ frameworks }) => {
        const daily = frameworks.filter((f) =>
          f.samplingPeriods.some((p) => ["1d", "daily", "day"].includes(p)),
        );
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
          setPicked(states[0]?.stateId ?? "1m");
        }
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [symbol]);
  async function save(item?: FrameworkInstance) {
    setSaving(true);
    setError("");
    try {
      const options = item
        ? { enabled: !item.enabled }
        : picked === "1m"
          ? { samplingPeriod: "1m" }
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
    picked === "1m" ? i.samplingPeriod === "1m" : i.stateId === picked,
  );
  return (
    <details className="paper">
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

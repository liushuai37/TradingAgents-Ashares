import { useEffect, useState } from "react";
import { MethodTable } from "./MethodReadout";
import { shown, useSnapshot } from "./review-data";
import { request } from "./task-data";

type Monitor = {
  symbol: string;
  quantity: number;
  required: boolean;
  enabled: boolean;
  status: string;
  lastSample: {
    checkedAt: string;
    value: number | null;
    unrealized: number | null;
    reason: string | null;
    quote: { date: string; price: number; source: string } | null;
  } | null;
};
const statusText: Record<string, string> = {
  unknown: "未核实",
  awaiting_evaluation: "等待首次估值",
  disabled: "已关闭",
  observed: "已估值",
  prior_close: "使用前收盘价",
  older_minute: "使用较早分钟价",
  overdue: "估值任务逾期",
  failed: "估值失败",
  calendar_unknown: "交易日历待核实",
  awaiting_daily_close: "收盘后等待正式日线",
};

export function PositionMonitors({ mode, revision }: { mode: string; revision: number }) {
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const timer = window.setInterval(() => setRefresh((n) => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const path = "/api/research/portfolio/monitors";
  const list = useSnapshot<{ monitors: Monitor[] }>(`${path}?mode=${mode}`, revision + refresh);
  async function toggle(item: Monitor) {
    setBusy(item.symbol);
    setError("");
    try {
      await request(`${path}/${encodeURIComponent(item.symbol)}?mode=${mode}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !item.enabled }),
      });
      setRefresh((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <section className="paper review-section">
      <h2>当前持仓监控</h2>
      {error || list.error ? <p role="alert">{error || list.error}</p> : null}
      {list.data?.monitors.length ? (
        <MethodTable
          caption="后台估值"
          headings={[
            "股票",
            "股数",
            "监控状态",
            "报价",
            "持仓市值 / 浮盈亏（元）",
            "最近执行（上海）",
            "监控设置",
          ]}
          rows={list.data.monitors.map((m) => {
            const sample = m.lastSample;
            const status = statusText[m.status] ?? m.status;
            return [
              m.symbol,
              m.quantity,
              sample?.reason ? status + " · " + sample.reason : status,
              sample?.quote
                ? `${sample.quote.date} · ${shown(sample.quote.price)} 元 · ${sample.quote.source}`
                : "—",
              `${shown(sample?.value)} / ${shown(sample?.unrealized)}`,
              sample?.checkedAt
                ? new Date(sample.checkedAt).toLocaleString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                    hour12: false,
                  })
                : "—",
              m.required ? (
                "持仓期间持续监控"
              ) : (
                <button key={m.symbol} type="button" disabled={!!busy} onClick={() => toggle(m)}>
                  {m.enabled ? "关闭监控" : "启用监控"}
                </button>
              ),
            ];
          })}
        />
      ) : list.data ? (
        <p>该账本尚无监控记录。</p>
      ) : (
        !list.error && <p role="status">正在读取监控状态…</p>
      )}
    </section>
  );
}

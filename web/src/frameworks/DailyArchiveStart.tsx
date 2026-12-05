import { type FormEvent, useRef, useState } from "react";
import { shanghaiToday } from "../dataset-query";
import { request } from "../task-data";

export type ArchiveReceipt = { source: string; t0: string; tradeDate: string; dataVersion: string };
export function DailyArchiveStart({
  symbol,
  onReady,
}: {
  symbol: string;
  onReady: (receipt: ArchiveReceipt) => void;
}) {
  const [start, setStart] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [receipt, setReceipt] = useState<ArchiveReceipt | null>(null);
  const pending = useRef(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!start || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setReceipt(null);
    try {
      const r = await request<ArchiveReceipt>(
        "/api/research/framework-instances/" + encodeURIComponent(symbol) + "/daily-archive",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ start }),
        },
      );
      if (r.t0 !== start || !r.dataVersion || !r.source || !r.tradeDate)
        throw new Error("归档回执与所选起算日期不符，请核对后重试。");
      setReceipt(r);
      onReady(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : "初始化日线归档失败。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="framework-details">
      <h4>初始化日线归档</h4>
      <form className="framework-filter" onSubmit={submit}>
        <label>
          研究起算日期（T0）{" "}
          <input
            type="date"
            required
            max={shanghaiToday()}
            value={start}
            disabled={busy}
            onChange={(e) => {
              setStart(e.target.value);
              setReceipt(null);
              setError("");
            }}
          />
        </label>
        <button type="submit" disabled={busy || !start}>
          {busy ? "正在读取共享行情…" : "从共享行情初始化"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {receipt && (
        <p role="status">
          归档已就绪 · 来源 {receipt.source} · T0 {receipt.t0} · 行情至 {receipt.tradeDate} · 版本{" "}
          <code title={receipt.dataVersion}>{receipt.dataVersion.slice(0, 12)}</code>
          。可在计算实例中选择此起点的日线框架。
        </p>
      )}
    </section>
  );
}

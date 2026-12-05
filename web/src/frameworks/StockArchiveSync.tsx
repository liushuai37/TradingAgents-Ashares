import { useEffect, useRef, useState } from "react";
import { momentText } from "../cockpit/cockpit-data";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";

type Status = {
  symbol: string;
  asOf: string;
  state: string;
  reason?: string | null;
  completedDays: number;
  totalDays: number;
  completeCoverageDays?: number;
  updatedAt?: string;
  stateId?: string | null;
};
const states: Record<string, string> = {
  idle: "尚未查询",
  queued: "已排队",
  running: "采集中",
  complete: "已完成",
  unavailable: "采集不可用",
  failed: "采集失败",
};
const shanghaiDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
type Kind = "dragon" | "rotation";
const wording = {
  dragon: {
    title: "采集龙虎榜披露",
    submit: "采集最近 10 个开市日",
    progress: "披露采集进度",
    partial: "席位覆盖不全",
  },
  rotation: {
    title: "同步板块轮动",
    submit: "同步行业行情与归属",
    progress: "行业行情同步进度",
    partial: "行业数据覆盖不全",
  },
};
export function ArchiveProgress({ receipt: r, kind = "dragon" }: { receipt: Status; kind?: Kind }) {
  return (
    <div role="status">
      <p>
        {r.asOf} · {r.state === "partial" ? wording[kind].partial : (states[r.state] ?? r.state)}
        {r.totalDays > 0 && (
          <>
            {" "}
            · 已完成 {r.completedDays}/{r.totalDays} 个开市日
          </>
        )}
        {r.updatedAt && <> · 更新于 {momentText(r.updatedAt)}</>}
        {r.completeCoverageDays != null && <> · 其中 {r.completeCoverageDays} 日覆盖完整</>}
      </p>
      {r.totalDays > 0 && (
        <progress aria-label={wording[kind].progress} max={r.totalDays} value={r.completedDays} />
      )}
      {r.reason && <p>{r.reason}</p>}
    </div>
  );
}

export function StockArchiveSync({
  symbol,
  kind,
  onRefresh,
}: {
  symbol: string;
  kind: Kind;
  onRefresh: () => void;
}) {
  const today = shanghaiDay.format(new Date());
  const [selectedDay, setDay] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [sent, setSent] = useState<Status>();
  const base = "/api/research/framework-instances/" + encodeURIComponent(symbol) + "/" + kind + "-sync";
  const earliest = kind === "rotation" ? "2021-12-13" : "";
  const read = useMonitorSnapshot<Status>(
    selectedDay === null
      ? base
      : selectedDay && selectedDay >= earliest && selectedDay <= today
        ? base + "?" + new URLSearchParams({ asOf: selectedDay })
        : null,
    true,
  );
  const day = selectedDay ?? read.data?.asOf ?? "";
  const valid = !!day && day >= earliest && day <= today;
  const received = read.data?.asOf === day && read.data.symbol === symbol ? read.data : undefined;
  const posted = sent?.asOf === day && sent.symbol === symbol ? sent : undefined;
  const r =
    posted && (!received || (posted.updatedAt ?? "") > (received.updatedAt ?? "")) ? posted : received;
  const lastArchive = useRef("");
  useEffect(() => {
    if (r?.stateId && r.stateId !== lastArchive.current) {
      lastArchive.current = r.stateId;
      onRefresh();
    }
  }, [r?.stateId, onRefresh]);
  return (
    <section className="paper monitor-panel">
      <h2>{wording[kind].title}</h2>
      <form
        className="framework-filter"
        onSubmit={async (e) => {
          e.preventDefault();
          setPending(true);
          setFailure("");
          try {
            const result = await request<Status>(base, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ asOf: day }),
            });
            if (result.symbol !== symbol || result.asOf !== day) throw new Error("回执与本次查询不一致。");
            setSent(result);
            read.refresh();
          } catch (error) {
            setFailure(error instanceof Error ? error.message : "采集请求失败");
          } finally {
            setPending(false);
          }
        }}
      >
        <label>
          采集截止日{" "}
          <input
            type="date"
            required
            min={earliest || undefined}
            max={today}
            value={day}
            disabled={pending}
            onChange={(e) => {
              setDay(e.target.value);
              setFailure("");
            }}
          />
        </label>
        <button type="submit" disabled={!valid || pending || r?.state === "running" || r?.state === "queued"}>
          {pending ? "正在提交…" : wording[kind].submit}
        </button>
        <button
          type="button"
          disabled={pending || !valid}
          onClick={() => {
            read.refresh();
            onRefresh();
          }}
        >
          刷新状态与归档
        </button>
      </form>
      {r && <ArchiveProgress kind={kind} receipt={r} />}
      {read.loading && !r && <p role="status">正在读取任务进度…</p>}
      {(failure || read.error) && <p role="alert">{failure || read.error}</p>}
    </section>
  );
}

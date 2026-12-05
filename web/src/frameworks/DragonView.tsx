import { useCallback, useEffect, useRef, useState } from "react";
import { momentText } from "../cockpit/cockpit-data";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { DailyArchiveView } from "./DailyArchiveView";
import { ReadDragonObservation } from "./DragonObservation";
import type { FrameworkViewProps } from "./framework-route";

type Status = {
  symbol: string;
  asOf: string;
  state: string;
  reason?: string | null;
  completedDays: number;
  totalDays: number;
  updatedAt?: string;
  stateId?: string | null;
};
const states: Record<string, string> = {
  idle: "尚未查询",
  queued: "已排队",
  running: "采集中",
  complete: "已完成",
  partial: "席位覆盖不全",
  unavailable: "采集不可用",
  failed: "采集失败",
};
const shanghaiDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function DragonProgress({ receipt: r }: { receipt: Status }) {
  return (
    <div role="status">
      <p>
        {r.asOf} · {states[r.state] ?? r.state}
        {r.totalDays > 0 && (
          <>
            {" "}
            · 已完成 {r.completedDays}/{r.totalDays} 个开市日
          </>
        )}
        {r.updatedAt && <> · 更新于 {momentText(r.updatedAt)}</>}
      </p>
      {r.totalDays > 0 && <progress aria-label="披露采集进度" max={r.totalDays} value={r.completedDays} />}
      {r.reason && <p>{r.reason}</p>}
    </div>
  );
}

function DragonSync({ symbol, onRefresh }: { symbol: string; onRefresh: () => void }) {
  const today = shanghaiDay.format(new Date());
  const [selectedDay, setDay] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [sent, setSent] = useState<Status>();
  const base = "/api/research/framework-instances/" + encodeURIComponent(symbol) + "/dragon-sync";
  const read = useMonitorSnapshot<Status>(
    selectedDay === null
      ? base
      : selectedDay && selectedDay <= today
        ? base + "?" + new URLSearchParams({ asOf: selectedDay })
        : null,
    true,
  );
  const day = selectedDay ?? read.data?.asOf ?? "";
  const valid = !!day && day <= today;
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
      <h2>采集龙虎榜披露</h2>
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
          {pending ? "正在提交…" : "采集最近 10 个开市日"}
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
      {r && <DragonProgress receipt={r} />}
      {read.loading && !r && <p role="status">正在读取任务进度…</p>}
      {(failure || read.error) && <p role="alert">{failure || read.error}</p>}
    </section>
  );
}
export default function DragonView(props: FrameworkViewProps) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  return (
    <>
      <DailyArchiveView
        key={revision}
        {...props}
        subject="龙虎榜披露"
        action="查看披露"
        Detail={ReadDragonObservation}
      />
      {props.symbol && <DragonSync key={props.symbol} symbol={props.symbol} onRefresh={refresh} />}
    </>
  );
}

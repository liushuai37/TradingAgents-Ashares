import { LinkOutlined, ReloadOutlined, StopOutlined } from "@ant-design/icons";
import { useRef, useState } from "react";
import { api, request, type Task, taskHref } from "./task-data";

export function TaskActions({
  task,
  onUpdate,
  onCreate,
}: {
  task: Task;
  onUpdate: (task: Task) => void;
  onCreate: (task: Task) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const intent = useRef("");
  const inFlight = useRef(false);
  const retries = task.retryIds ?? [];
  async function send(action: "retry" | "cancel") {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const headers = new Headers();
      if (action === "retry") {
        intent.current ||= crypto.randomUUID();
        headers.set("Idempotency-Key", intent.current);
      }
      const updated = await request<Task>(`${api}/${encodeURIComponent(task.id)}/${action}`, {
        method: "POST",
        headers,
      });
      if (action === "retry") onCreate(updated);
      else onUpdate(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "任务操作失败，请重试。");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      {(task.status === "queued" || task.status === "running") && (
        <button className="repeat-button" type="button" disabled={busy} onClick={() => void send("cancel")}>
          <StopOutlined />
          {task.status === "queued" ? "取消排队" : "停止研究"}
        </button>
      )}
      {task.status === "cancelling" && <span role="status">正在停止…</span>}
      {(task.status === "failed" || task.status === "cancelled") && (
        <button className="repeat-button" type="button" disabled={busy} onClick={() => void send("retry")}>
          <ReloadOutlined />
          重试研究
        </button>
      )}
      {task.retryOf && (
        <a className="repeat-button" href={taskHref(task.retryOf)}>
          <LinkOutlined />
          上一次尝试
        </a>
      )}
      {task.rootId && task.rootId !== task.id && task.rootId !== task.retryOf && (
        <a className="repeat-button" href={taskHref(task.rootId)}>
          最初任务
        </a>
      )}
      {retries.map((id, i) => (
        <a className="repeat-button" key={id} href={taskHref(id)}>
          <LinkOutlined />
          查看重试{retries.length > 1 ? ` ${i + 1}` : ""}
        </a>
      ))}
      {error && (
        <span role="alert" className="error-note">
          {error}
        </span>
      )}
    </>
  );
}

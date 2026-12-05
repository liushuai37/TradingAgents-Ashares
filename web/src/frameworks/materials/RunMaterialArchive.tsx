import { useState } from "react";
import { sessionsApi } from "../../session-data";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";
import { kinds, moment, type RunMaterials } from "./materials-data";
import "./materials.css";

export function RunMaterialList({ value, sid, rid }: { value: RunMaterials; sid: string; rid: string }) {
  if (value.sessionId !== sid || value.runId !== rid)
    return <p role="alert">返回的资料不属于当前研究轮次。</p>;
  if (value.coverage === "unrecorded") return <p>此轮研究未记录资料原文和版本。</p>;
  if (!value.materials.length) return <p>此轮研究没有装配文字资料。</p>;
  return (
    <ul className="revision-list">
      {value.materials.map((item) => (
        <li key={item.id}>
          <details>
            <summary>
              {item.label} · {kinds[item.kind]} · {item.version.slice(0, 12)}
            </summary>
            <p>
              {item.owner} · {moment(item.updatedAt)}（上海时间）
            </p>
            <div className="material-version">
              冻结版本 <code>{item.version}</code>
            </div>
            <pre className="material-source">{item.content}</pre>
          </details>
        </li>
      ))}
    </ul>
  );
}

export function RunMaterialArchive({ sid, rid }: { sid: string; rid: string }) {
  const [open, setOpen] = useState(false);
  const reading = useMonitorSnapshot<RunMaterials>(
    open
      ? sessionsApi + "/" + encodeURIComponent(sid) + "/runs/" + encodeURIComponent(rid) + "/materials"
      : null,
    false,
  );
  return (
    <details className="paper monitor-panel material-archive" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>本轮研究使用的资料与版本</summary>
      {open &&
        (reading.error ? (
          <p role="alert" className="error-note">
            {reading.error}{" "}
            <button type="button" onClick={reading.refresh}>
              重新读取
            </button>
          </p>
        ) : reading.data ? (
          <RunMaterialList value={reading.data} sid={sid} rid={rid} />
        ) : (
          <p role="status">正在读取本轮冻结的资料…</p>
        ))}
    </details>
  );
}

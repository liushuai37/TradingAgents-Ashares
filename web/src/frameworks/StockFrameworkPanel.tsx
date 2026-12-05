import { useState } from "react";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { FrameworkView } from "./FrameworkView";
import type { Framework } from "./framework-route";
import "./frameworks.css";

export function StockFrameworkPanel({ symbol }: { symbol: string }) {
  const [open, setOpen] = useState(false);
  const [frameworkId, setFrameworkId] = useState("");
  const [observation, setObservation] = useState({ state: "", asOf: "" });
  const view = useMonitorSnapshot<{ frameworks: Framework[] }>(
    open ? "/api/research/frameworks" : null,
    false,
  );
  const frameworks = view.data?.frameworks ?? [];
  const framework = frameworks.find((f) => f.id === frameworkId) ?? frameworks[0];
  return (
    <details className="paper monitor-panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看该股的研究框架快照</summary>
      {open && (
        <>
          {view.error && (
            <p role="alert">
              {view.error}{" "}
              <button type="button" onClick={view.refresh}>
                重试
              </button>
            </p>
          )}
          {!view.error && !view.data && <p role="status">正在读取框架目录…</p>}
          {view.data && !framework && <p>暂无已注册框架。</p>}
          {framework && (
            <>
              <label>
                研究框架{" "}
                <select
                  value={framework.id}
                  onChange={(e) => {
                    setFrameworkId(e.target.value);
                    setObservation({ state: "", asOf: "" });
                  }}
                >
                  {frameworks.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
              <FrameworkView
                framework={framework}
                symbol={symbol}
                {...observation}
                onSelect={(state, asOf) => setObservation({ state, asOf })}
              />
            </>
          )}
        </>
      )}
    </details>
  );
}

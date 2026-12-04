import { useEffect, useRef, useState } from "react";
import { type ChartView, defaultView } from "./chart-layers";
import { request } from "./task-data";

/** The parent remounts this editor for each snapshot, period and price basis. */
export function useChartView(path?: string) {
  const [view, setView] = useState(defaultView);
  const [busy, setBusy] = useState(Boolean(path));
  const [error, setError] = useState("");
  const [_reload, setReload] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    setBusy(true);
    request<ChartView>(path, { signal: abort.signal })
      .then((value) => {
        if (!abort.signal.aborted) {
          setView(value);
          setError("");
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [path]);
  async function change(next: ChartView) {
    if (pending.current || busy || error) return;
    setView(next);
    if (!path) return;
    pending.current = true;
    setBusy(true);
    const { main, oscillator, volume, layers, revision } = next;
    try {
      setView(
        await request<ChartView>(path, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ main, oscillator, volume, layers, revision }),
        }),
      );
    } catch (e) {
      setView(view);
      setError(e instanceof Error ? e.message : "保存图层失败。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { view, change, busy, error, reload: () => setReload((n) => n + 1) };
}

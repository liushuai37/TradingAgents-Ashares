import { useEffect, useState } from "react";
import { request } from "./task-data";

/** Poll serially, and retain a successful reading on errors only for the same query. */
export function useMonitorSnapshot<T>(path: string | null, autoRefresh: boolean) {
  const [snapshot, setSnapshot] = useState<{ path: string; data: T }>();
  const [failure, setFailure] = useState<{ path: string; message: string }>();
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!path) return;
    const query = path;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      setLoading(true);
      setFailure(undefined);
      try {
        const data = await request<T>(query, {
          signal: controller.signal,
          cache: revision ? "reload" : "no-store",
        });
        if (!controller.signal.aborted) setSnapshot({ path: query, data });
      } catch (reason) {
        if (!controller.signal.aborted) {
          setFailure({
            path: query,
            message: reason instanceof Error ? reason.message : "行情服务暂时不可用",
          });
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          if (autoRefresh) timer = window.setTimeout(load, 30_000);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [path, autoRefresh, revision]);

  return {
    data: snapshot?.path === path ? snapshot?.data : undefined,
    error: failure?.path === path ? failure?.message : undefined,
    loading,
    refresh: () => setRevision((n) => n + 1),
  };
}

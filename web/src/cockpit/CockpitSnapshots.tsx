import { useEffect, useRef, useState } from "react";
import { request } from "../task-data";
import type { CockpitPortfolio, MarketOverview } from "./cockpit-data";
import { publishCockpitUrl } from "./stock-route";

type Mode = "offline" | "tushare";
type Entry = { id: string; mode: Mode; asOf: string; capturedAt: string; knownAt: string };
export type FrozenCockpit = Entry & { market: MarketOverview; portfolio: CockpitPortfolio };
const path = "/api/cockpit/snapshots";
const local = (s: string) =>
  new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

export function CockpitSnapshots({
  mode,
  asOf,
  knownAt,
  initialId,
  onOpen,
}: {
  mode: Mode;
  asOf: string;
  knownAt?: string;
  initialId?: string | null;
  onOpen: (value: FrozenCockpit | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<Entry | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<number | null>(0);
  const [revision, setRevision] = useState(0);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(true);
  const requestId = useRef(0);
  const action = useRef<AbortController | null>(null);
  const onSelect = useRef(onOpen);
  onSelect.current = onOpen;
  const intent = useRef<{ body: string; key: string } | null>(null);
  const select = (value: FrozenCockpit | null) => {
    setActive(value);
    onSelect.current(value);
    const url = new URL(window.location.href);
    const p = new URLSearchParams(url.hash.slice(1));
    if (value) {
      p.set("snapshot", value.id);
      p.set("asOf", value.asOf);
      p.set("mode", value.mode);
      p.set("knownAt", value.knownAt);
    } else {
      p.delete("snapshot");
      p.delete("knownAt");
    }
    url.hash = p.toString();
    publishCockpitUrl(url.hash);
  };
  async function load(pathname: string, options?: RequestInit) {
    action.current?.abort();
    const ctrl = new AbortController();
    action.current = ctrl;
    setError("");
    setBusy(true);
    try {
      const value = await request<FrozenCockpit>(pathname, { ...options, signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (value.mode !== mode || value.asOf !== asOf) throw new Error("档案所属账户或观察日与当前页面不符。");
      select(value);
      if (options?.method === "POST") {
        intent.current = null;
        setRevision((n) => n + 1);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : "快照读取失败");
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    setActive(null);
    setError("");
    setBusy(false);
    setOpen(Boolean(initialId));
    intent.current = null;
    if (initialId) void load(path + "/" + encodeURIComponent(initialId));
    return () => {
      action.current?.abort();
      requestId.current++;
    };
  }, [mode, asOf, initialId]);
  useEffect(() => {
    if (!open) return;
    const seq = ++requestId.current;
    const ctrl = new AbortController();
    setListLoading(true);
    setEntries([]);
    setListError("");
    setNext(null);
    request<{ snapshots: Entry[]; nextOffset: number | null }>(
      path + "?" + new URLSearchParams({ mode, asOf }),
      { signal: ctrl.signal },
    )
      .then((page) => {
        if (!ctrl.signal.aborted && seq === requestId.current) {
          setEntries(page.snapshots);
          setNext(page.nextOffset);
        }
      })
      .catch((e: Error) => {
        if (!ctrl.signal.aborted) setListError(e.message);
      })
      .finally(() => {
        if (!ctrl.signal.aborted && seq === requestId.current) setListLoading(false);
      });
    return () => {
      ctrl.abort();
      requestId.current++;
    };
  }, [mode, asOf, open, revision]);
  async function more() {
    if (next === null) return;
    const seq = ++requestId.current;
    setNext(null);
    setListError("");
    try {
      const page = await request<{ snapshots: Entry[]; nextOffset: number | null }>(
        path + "?" + new URLSearchParams({ mode, asOf, offset: String(next) }),
      );
      if (seq === requestId.current) {
        setEntries((old) => [...new Map([...old, ...page.snapshots].map((r) => [r.id, r])).values()]);
        setNext(page.nextOffset);
      }
    } catch (e) {
      if (seq === requestId.current) {
        setNext(next);
        setListError(e instanceof Error ? e.message : "读取失败");
      }
    }
  }
  function save() {
    const body = JSON.stringify({ mode, asOf, knownAt });
    if (intent.current?.body !== body) intent.current = { body, key: crypto.randomUUID() };
    void load(path, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", "Idempotency-Key": intent.current.key },
    });
  }
  function leave() {
    action.current?.abort();
    setBusy(false);
    setError("");
    select(null);
  }
  return (
    <section className="paper monitor-panel" aria-label="驾驶舱快照">
      <h2>驾驶舱快照</h2>
      {active && (
        <p>
          观察时点 {local(active.knownAt)} · 归档时间 {local(active.capturedAt)}（上海时间）
        </p>
      )}
      <div className="monitor-actions">
        {!active && (
          <button type="button" disabled={busy} onClick={save}>
            采集并保存快照
          </button>
        )}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起快照列表" : "查看当日快照"}
        </button>
        {(active || initialId) && (
          <button type="button" onClick={leave}>
            返回实时视图
          </button>
        )}
        {active && (
          <a
            href={
              "#" +
              new URLSearchParams({ view: "new", cockpit: active.id, mode: active.mode, asOf: active.asOf })
            }
          >
            用此快照发起研究
          </a>
        )}
      </div>
      {busy && <p role="status">正在读取驾驶舱快照…</p>}
      {error && <p role="alert">{error}</p>}
      {open && (
        <div>
          {listError && (
            <p role="alert">
              {listError}{" "}
              <button type="button" onClick={() => setRevision((n) => n + 1)}>
                重试
              </button>
            </p>
          )}
          {listLoading && <p role="status">正在读取快照列表…</p>}
          {!listLoading && !listError && !entries.length && <p>此账户在所选日期暂无已列出的快照。</p>}
          {entries.length > 0 && (
            <ul>
              {entries.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    disabled={busy || active?.id === e.id}
                    onClick={() => void load(path + "/" + e.id)}
                  >
                    观察 {local(e.knownAt)} · 保存 {local(e.capturedAt)}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {next !== null && next > 0 && (
            <button type="button" onClick={() => void more()}>
              加载更多
            </button>
          )}
        </div>
      )}
    </section>
  );
}

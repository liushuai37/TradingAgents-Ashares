import { ArrowRightOutlined, DatabaseOutlined, ExportOutlined, SearchOutlined } from "@ant-design/icons";
import { type FormEvent, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DatasetQuery, DatasetResult } from "../../src/data/ashares/datasets";
import { CALENDAR_EXCHANGES } from "../../src/data/ashares/exchanges";
import { DatasetResults } from "./DatasetResults";
import { fieldLabel } from "./dataset-display";
import {
  type CatalogItem,
  carryQueryWindow,
  dataApi,
  type QueryDraft,
  type QueryWindow,
  queryDraft,
  queryParams,
  researchSeed,
  shanghaiToday,
  symbolInputs,
} from "./dataset-query";
import { InstrumentPicker } from "./InstrumentPicker";
import { lastSymbol, rememberSymbol } from "./instrument-selection";
import { datasetHref, type ResearchInput, request } from "./task-data";
import "./dataset-explorer.css";

type Load<T> =
  | { state: "idle" | "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; value: T };
type StartResearch = (seed: ResearchInput) => void;

function subscribeRoute(notify: () => void) {
  window.addEventListener("hashchange", notify);
  return () => window.removeEventListener("hashchange", notify);
}

function groupsOf(items: CatalogItem[], search: string) {
  const groups = new Map<string, CatalogItem[]>();
  const query = search.trim().toLowerCase();
  for (const item of items) {
    if (!`${item.category} ${item.id} ${item.label}`.toLowerCase().includes(query)) continue;
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category)?.push(item);
  }
  return groups;
}

function Catalog({
  items,
  current,
  onPick,
}: {
  items: CatalogItem[];
  current: CatalogItem;
  onPick: (item: CatalogItem) => void;
}) {
  const [search, setSearch] = useState("");
  const selector = useRef<HTMLDetailsElement>(null);
  const wide = useRef<boolean | null>(null);
  useEffect(() => {
    const container = selector.current?.closest(".dataset-layout");
    if (!container) return;
    function setWidth(width: number) {
      const open = width >= 780;
      if (wide.current !== open && selector.current) selector.current.open = open;
      wide.current = open;
    }
    setWidth(container.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  function choose(item: CatalogItem) {
    onPick(item);
    if (selector.current && !wide.current) {
      selector.current.open = false;
      selector.current.querySelector("summary")?.focus();
    }
  }
  const groups = groupsOf(items, search);
  return (
    <aside className="paper dataset-catalog">
      <details ref={selector} className="dataset-selector">
        <summary className="dataset-toggle">
          数据目录 <span>{items.length} 项</span>
        </summary>
        <div className="dataset-filter">
          <label htmlFor="dataset-search">搜索数据集</label>
          <input
            id="dataset-search"
            type="search"
            autoComplete="off"
            value={search}
            placeholder="名称、分类或接口名"
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <nav className="dataset-groups" aria-label="数据集">
          {Array.from(groups, ([category, entries]) => (
            <section key={category}>
              <h3>{category}</h3>
              {entries.map((entry) => (
                <button
                  className="dataset-option"
                  type="button"
                  key={entry.id}
                  aria-current={entry.id === current.id ? "true" : undefined}
                  onClick={() => choose(entry)}
                >
                  <span>{entry.label}</span>
                  <code>{entry.id}</code>
                </button>
              ))}
            </section>
          ))}
        </nav>
        {!groups.size && (
          <p className="dataset-status" role="status">
            没有找到匹配的数据集。
          </p>
        )}
      </details>
    </aside>
  );
}

function QueryFields({
  item,
  draft,
  onEdit,
  today,
}: {
  item: CatalogItem;
  draft: QueryDraft;
  onEdit: (key: keyof QueryDraft, value: string) => void;
  today: string;
}) {
  const symbol = symbolInputs[item.scope];
  const isRange = item.window !== "current" && item.window !== "single";
  return (
    <div className="dataset-inputs">
      <div className="dataset-field">
        {item.scope === "market" ? (
          <>
            <label htmlFor="ds-symbol">{symbol.label}</label>
            <select
              id="ds-symbol"
              required
              value={draft.symbol}
              onChange={(e) => onEdit("symbol", e.target.value)}
            >
              {!draft.symbol && <option value="">请选择交易所</option>}
              {Object.entries(CALENDAR_EXCHANGES).map(([code, label]) => (
                <option key={code} value={code}>
                  {label}（{code}）
                </option>
              ))}
            </select>
          </>
        ) : (
          <InstrumentPicker
            id="ds-symbol"
            label={symbol.label}
            kind={item.scope}
            required
            value={draft.symbol}
            onChange={(code) => onEdit("symbol", code)}
          />
        )}
      </div>
      {isRange && (
        <div className="dataset-field">
          <label htmlFor="ds-from">起始日（选填）</label>
          <input
            id="ds-from"
            type="date"
            max={draft.asOf || today}
            value={draft.from}
            onChange={(e) => onEdit("from", e.target.value)}
          />
        </div>
      )}
      <div className="dataset-field">
        <label htmlFor="ds-asof">
          {item.window === "current" ? "快照日期" : item.window === "single" ? "查询日期" : "截止日"}
        </label>
        <input
          id="ds-asof"
          type="date"
          required
          readOnly={item.window === "current"}
          max={today}
          value={draft.asOf}
          onChange={(e) => onEdit("asOf", e.target.value)}
        />
      </div>
      <div className="dataset-field">
        <label htmlFor="ds-limit">最多返回（行）</label>
        <input
          id="ds-limit"
          type="number"
          inputMode="numeric"
          required
          min={1}
          max={200}
          step={1}
          value={draft.limit}
          onChange={(e) => onEdit("limit", e.target.value)}
        />
      </div>
    </div>
  );
}

function queryPath(query: DatasetQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return `${dataApi}/query?${params}`;
}

function QueryPanel({
  item,
  hash,
  queryWindow,
  onResearch,
}: {
  item: CatalogItem;
  hash: string;
  queryWindow: RefObject<QueryWindow>;
  onResearch: StartResearch;
}) {
  const route = new URLSearchParams(hash.slice(1));
  const today = shanghaiToday();
  const [draft, setDraft] = useState(() => queryDraft(item, route, today, lastSymbol(item.scope)));
  const [load, setLoad] = useState<Load<DatasetResult>>({ state: "idle" });
  const [attempt, setAttempt] = useState(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    queryWindow.current = carryQueryWindow(queryWindow.current, item.window, draft, today);
  }, [queryWindow, item.window, draft, today]);
  useEffect(() => {
    const linked = new URLSearchParams(hash.slice(1)).get("symbol");
    if (linked) rememberSymbol(item.scope, linked.toUpperCase());
  }, [hash, item.scope]);
  // The enclosing panel remounts for a new route. Only a submitted query is replayed.
  useEffect(() => {
    const saved = new URLSearchParams(hash.slice(1));
    if (saved.get("run") !== "1") return;
    const controller = new AbortController();
    active.current = controller;
    setLoad({ state: "loading" });
    async function run() {
      try {
        const replay = queryDraft(item, saved, today);
        replay.asOf = saved.get("asOf") ?? replay.asOf;
        const query = queryParams(item, replay, today);
        const value = await request<DatasetResult>(queryPath(query), {
          signal: controller.signal,
          cache: attempt ? "reload" : "no-store",
        });
        if (!controller.signal.aborted) setLoad({ state: "ready", value });
      } catch (e) {
        if (!controller.signal.aborted)
          setLoad({ state: "error", message: e instanceof Error ? e.message : "数据查询失败。" });
      }
    }
    void run();
    return () => controller.abort();
  }, [item, hash, today, attempt]);

  function edit(key: keyof QueryDraft, value: string) {
    if (key === "symbol") rememberSymbol(item.scope, value);
    active.current?.abort();
    setLoad({ state: "idle" });
    setDraft((previous) => ({ ...previous, [key]: value }));
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    try {
      const next = `${datasetHref(queryParams(item, draft, today))}&run=1`;
      if (next === window.location.hash) setAttempt((n) => n + 1);
      else window.location.hash = next;
    } catch (err) {
      setLoad({ state: "error", message: err instanceof Error ? err.message : "请检查查询条件。" });
    }
  }

  return (
    <div className="dataset-workspace">
      <section className="paper dataset-query" aria-labelledby="dataset-title">
        <header className="dataset-heading">
          <div>
            <h2 id="dataset-title">{item.label}</h2>
            <code>{item.id}</code>
          </div>
          <a href={`https://tushare.pro/document/2?doc_id=${item.docId}`} target="_blank" rel="noreferrer">
            接口文档 <ExportOutlined />
          </a>
        </header>
        <p className="dataset-description">{item.description}</p>
        <form className="dataset-form" onSubmit={submit}>
          <QueryFields item={item} draft={draft} onEdit={edit} today={today} />
          <div className="dataset-actions">
            <button type="submit" className="primary" disabled={load.state === "loading"}>
              <SearchOutlined />
              {load.state === "loading" ? "查询中…" : "查询数据"}
            </button>
          </div>
        </form>
        <details className="dataset-fields">
          <summary>查看返回字段（{item.fields.length}）</summary>
          <ul>
            {item.fields.map((f) => (
              <li key={f}>
                {fieldLabel(item.id, f)} <code>{f}</code>
              </li>
            ))}
          </ul>
        </details>
      </section>
      {load.state === "loading" && (
        <p className="dataset-status" role="status">
          正在查询{item.label}…
        </p>
      )}
      {load.state === "error" && (
        <p className="error-note" role="alert">
          {load.message}
        </p>
      )}
      {load.state === "ready" && (
        <DatasetResults result={load.value} shownDescription={item.description}>
          {load.value.rows.length > 0 && (
            <div className="dataset-research-action">
              <button
                type="button"
                className="plain-button"
                onClick={() => onResearch(researchSeed(item, load.value, Number(draft.limit)))}
              >
                带入研究 <ArrowRightOutlined />
              </button>
              {item.scope === "stock" && load.value.symbol && (
                <a
                  className="text-action"
                  href={`#${new URLSearchParams({
                    view: "comparison",
                    mode: "tushare",
                    symbol: load.value.symbol,
                    from: load.value.from,
                    asOf: load.value.asOf,
                  })}`}
                >
                  对比行业与市场
                </a>
              )}
              {item.scope !== "stock" && <small>可在研究表单中选择要分析的股票。</small>}
            </div>
          )}
        </DatasetResults>
      )}
    </div>
  );
}

export function DatasetExplorer({ onResearch }: { onResearch: StartResearch }) {
  const hash = useSyncExternalStore(
    subscribeRoute,
    () => window.location.hash,
    () => "",
  );
  const route = new URLSearchParams(hash.slice(1));
  const queryWindow = useRef<QueryWindow>({});
  const [catalog, setCatalog] = useState<Load<CatalogItem[]>>({ state: "loading" });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCatalog({ state: "loading" });
    request<{ datasets: CatalogItem[] }>(`${dataApi}/datasets`, {
      signal: controller.signal,
      cache: retry ? "reload" : "default",
    })
      .then((data) => {
        if (!controller.signal.aborted) setCatalog({ state: "ready", value: data.datasets });
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setCatalog({ state: "error", message: e instanceof Error ? e.message : "目录暂时无法读取。" });
      });
    return () => controller.abort();
  }, [retry]);
  const items = catalog.state === "ready" ? catalog.value : [];
  const id = route.get("dataset");
  const current = items.find((i) => i.id === (id ?? "daily")) ?? items[0];
  function pick(item: CatalogItem) {
    if (item.id === id) return;
    const { asOf, from, limit } = queryWindow.current;
    const symbol = lastSymbol(item.scope);
    window.location.hash = datasetHref({
      dataset: item.id,
      ...(symbol ? { symbol } : {}),
      ...(asOf && item.window !== "current" ? { asOf } : {}),
      ...(from && item.window !== "current" && item.window !== "single" ? { from } : {}),
      ...(limit && limit !== 50 ? { limit } : {}),
    });
  }
  return (
    <div className="dataset-explorer">
      <header className="page-title">
        <span className="tile-icon">
          <DatabaseOutlined />
        </span>
        <h1>投研数据</h1>
      </header>
      {catalog.state === "loading" && (
        <p role="status" className="dataset-status">
          正在读取数据目录…
        </p>
      )}
      {catalog.state === "error" && (
        <div role="alert" className="error-note">
          {catalog.message}{" "}
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            重试
          </button>
        </div>
      )}
      {catalog.state === "ready" && !current && <p className="dataset-status">当前没有可查询的数据集。</p>}
      {current && (
        <div className="dataset-layout">
          <Catalog items={items} current={current} onPick={pick} />
          {id && id !== current.id ? (
            <p role="alert" className="error-note">
              此接口不在当前数据目录中，请重新选择。
            </p>
          ) : (
            <QueryPanel
              key={hash}
              item={current}
              hash={hash}
              queryWindow={queryWindow}
              onResearch={onResearch}
            />
          )}
        </div>
      )}
    </div>
  );
}

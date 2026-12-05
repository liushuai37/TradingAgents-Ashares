import { useRef, useState } from "react";
import { HttpError, request } from "../../task-data";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";
import { MaterialUsage } from "./MaterialUsage";
import {
  kinds,
  materialPath,
  materialsApi,
  materialsHref,
  moment,
  type Material,
  type MaterialText,
} from "./materials-data";
import "./materials.css";

export function Problem({ message, retry }: { message?: string | undefined; retry: () => void }) {
  if (!message) return null;
  return (
    <p role="alert" className="error-note">
      {message}{" "}
      <button type="button" onClick={retry}>
        重新读取
      </button>
    </p>
  );
}

export function RawVersion({ id, version }: { id: string; version: string }) {
  const reading = useMonitorSnapshot<MaterialText>(materialPath(id, version), false);
  const value = reading.data;
  if (reading.error) return <Problem message={reading.error} retry={reading.refresh} />;
  if (!value) return <p role="status">正在读取版本原文…</p>;
  if (value.version !== version || value.id !== id) return <p role="alert">返回的资料与所选版本不符。</p>;
  return <pre className="material-source">{value.content}</pre>;
}

function Versions({ id }: { id: string }) {
  const [offset, setOffset] = useState(0);
  const [show, setShow] = useState<number | null>(null);
  const limit = 10;
  const history = useMonitorSnapshot<{
    versions: { version: string; updatedAt: string; actor: string }[];
    nextOffset: number | null;
  }>(
    materialPath(id) + "/versions?" + new URLSearchParams({ offset: String(offset), limit: String(limit) }),
    false,
  );
  return (
    <div>
      <Problem message={history.error} retry={history.refresh} />
      {!history.data && !history.error && <p role="status">正在读取版本历史…</p>}
      {history.data && (
        <>
          <ul className="revision-list">
            {history.data.versions.map((item, index) => (
              <li key={item.version + ":" + index}>
                <button
                  type="button"
                  aria-expanded={show === index}
                  onClick={() => setShow(show === index ? null : index)}
                >
                  {moment(item.updatedAt)} · {item.version.slice(0, 12)}
                </button>{" "}
                <small>{item.actor}</small>
                {show === index && (
                  <>
                    <code>{item.version}</code>
                    <RawVersion id={id} version={item.version} />
                    <MaterialUsage id={id} version={item.version} />
                  </>
                )}
              </li>
            ))}
          </ul>
          {!history.data.versions.length && <p>该页暂无版本记录。</p>}
          <div className="material-actions">
            {offset > 0 && (
              <button
                onClick={() => {
                  setOffset(Math.max(0, offset - limit));
                  setShow(null);
                }}
              >
                上一页版本
              </button>
            )}
            {history.data.nextOffset !== null && (
              <button
                onClick={() => {
                  setOffset(history.data!.nextOffset!);
                  setShow(null);
                }}
              >
                下一页版本
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

type Drafts = Map<string, { base: string; content: string }>;

function Editor({
  initial,
  drafts,
  onSaved,
}: {
  initial: MaterialText;
  drafts: Drafts;
  onSaved: () => void;
}) {
  const restored = drafts.get(initial.id);
  const [current, setCurrent] = useState(initial);
  const [base, setBase] = useState(restored?.base ?? initial.version);
  const [draft, setDraft] = useState(restored?.content ?? initial.content);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<"loading" | "ready" | null>(
    restored && restored.base !== initial.version ? "ready" : null,
  );
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const [history, setHistory] = useState(false);
  async function reloadCurrent() {
    const value = await request<MaterialText>(materialPath(initial.id), { cache: "no-store" });
    if (value.id !== initial.id) throw new Error("服务器返回了不同的资料。");
    setCurrent(value);
    setConflict("ready");
  }
  async function save() {
    setBusy(true);
    setMessage("");
    setProblem("");
    try {
      const value = await request<MaterialText>(materialPath(initial.id), {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Research-Decision": "user" },
        body: JSON.stringify({ expectedVersion: base, content: draft }),
      });
      if (value.id !== initial.id || value.content !== draft)
        throw new Error("返回的正文与本次保存内容不一致，请重新读取资料。");
      setCurrent(value);
      setBase(value.version);
      setDraft(value.content);
      drafts.delete(initial.id);
      setMessage("已保存版本 " + value.version.slice(0, 12));
      onSaved();
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        setConflict("loading");
        try {
          await reloadCurrent();
        } catch (readError) {
          setProblem(readError instanceof Error ? readError.message : "当前版本读取失败。");
        }
      } else setProblem(e instanceof Error ? e.message : "资料保存失败。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="material-editor">
      <h2>{current.label}</h2>
      <div className="material-meta">
        {kinds[current.kind]} · {current.owner} · {moment(current.updatedAt)}（上海时间）
      </div>
      <div className="material-version">
        当前版本 <code>{current.version}</code>
      </div>
      <MaterialUsage key={current.version} id={initial.id} version={current.version} />
      <label>
        资料正文
        <textarea
          aria-label="资料正文"
          rows={16}
          spellCheck={false}
          value={draft}
          readOnly={busy}
          onChange={(e) => {
            const content = e.target.value;
            if (content === current.content && base === current.version) drafts.delete(initial.id);
            else drafts.set(initial.id, { base, content });
            setDraft(content);
            setMessage("");
          }}
        />
      </label>
      {conflict && (
        <div className="material-conflict" role="alert">
          <strong>这份资料有新版本，你的草稿已保留。</strong>
          {conflict === "ready" ? (
            <>
              <p>对照当前原文调整上方草稿，再确认使用当前版本作为编辑起点。</p>
              <details open>
                <summary>服务器当前原文</summary>
                <pre className="material-source">{current.content}</pre>
              </details>
              <button
                type="button"
                onClick={() => {
                  drafts.set(initial.id, { base: current.version, content: draft });
                  setBase(current.version);
                  setConflict(null);
                  setProblem("");
                }}
              >
                以当前版本为基准继续编辑
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setProblem("");
                try {
                  await reloadCurrent();
                } catch (e) {
                  setProblem(e instanceof Error ? e.message : "读取失败。");
                } finally {
                  setBusy(false);
                }
              }}
            >
              读取服务器当前版本
            </button>
          )}
        </div>
      )}
      {problem && (
        <p role="alert" className="error-note">
          {problem}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="material-actions">
        <button
          className="primary"
          type="button"
          disabled={busy || !!conflict || draft === current.content || !draft.trim()}
          onClick={() => void save()}
        >
          {busy ? "处理中…" : "保存新版本"}
        </button>
        <button
          className="plain-button"
          type="button"
          aria-expanded={history}
          onClick={() => setHistory(!history)}
        >
          {history ? "收起版本历史" : "查看版本历史"}
        </button>
      </div>
      {history && <Versions key={current.version} id={current.id} />}
    </div>
  );
}

function Document({ id, drafts, onSaved }: { id: string; drafts: Drafts; onSaved: () => void }) {
  const value = useMonitorSnapshot<MaterialText>(materialPath(id), false);
  if (value.error) return <Problem message={value.error} retry={value.refresh} />;
  if (!value.data) return <p role="status">正在读取资料原文…</p>;
  if (value.data.id !== id) return <p role="alert">返回的资料与选择不一致。</p>;
  return <Editor initial={value.data} drafts={drafts} onSaved={onSaved} />;
}

export function MaterialsDesk({ selected }: { selected: string }) {
  const list = useMonitorSnapshot<{ materials: Material[] }>(materialsApi, false);
  const [filter, setFilter] = useState("");
  const drafts = useRef<Drafts>(new Map());
  const items = list.data?.materials;
  const active = selected || items?.[0]?.id;
  const visible = items?.filter((item) => !filter || item.kind === filter);
  return (
    <div className="materials-columns">
      <section className="paper monitor-panel materials-list">
        <h2>资料目录</h2>
        <label>
          资料类型{" "}
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">全部</option>
            {Object.entries(kinds).map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <Problem message={list.error} retry={list.refresh} />
        {!items && !list.error && <p role="status">正在读取资料目录…</p>}
        {visible && (
          <ul>
            {visible.map((m) => (
              <li key={m.id}>
                <a aria-current={m.id === active ? "page" : undefined} href={materialsHref(m.id)}>
                  <strong>{m.label}</strong>
                  <small>
                    {kinds[m.kind]} · {m.owner}
                  </small>
                </a>
              </li>
            ))}
          </ul>
        )}
        {visible?.length === 0 && <p>此类型暂无可编辑资料。</p>}
      </section>
      {active && items && (
        <section className="paper monitor-panel">
          {items.some((item) => item.id === active) ? (
            <Document key={active} id={active} drafts={drafts.current} onSaved={list.refresh} />
          ) : (
            <p role="alert">所选资料未在目录中登记。</p>
          )}
        </section>
      )}
    </div>
  );
}

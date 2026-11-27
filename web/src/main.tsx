import {
  AppstoreOutlined,
  BranchesOutlined,
  DatabaseOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  RightOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ResearchForm } from "./ResearchForm";
import { TaskWorkspace } from "./TaskWorkspace";
import {
  api,
  modeText,
  type ResearchInput,
  request,
  statusText,
  type Task,
  type TaskView,
  taskHref,
  workspacePage,
} from "./task-data";
import "./style.css";

const DatasetExplorer = lazy(() =>
  import("./DatasetExplorer").then(({ DatasetExplorer }) => ({ default: DatasetExplorer })),
);
const pageTitles = { data: "投研数据", new: "发起研究", history: "研究记录", task: "研究工作台" };

const localTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
function History({
  items,
  more,
  onMore,
  pending,
}: {
  items: Task[];
  more: boolean;
  onMore: () => void;
  pending: boolean;
}) {
  return (
    <>
      <header className="page-title">
        <span className="tile-icon">
          <HistoryOutlined />
        </span>
        <h1>研究记录</h1>
      </header>
      <div className="paper history-list">
        {items.map((t) => (
          <a href={taskHref(t.id)} key={t.id}>
            <span className="tile-icon">
              <FolderOpenOutlined />
            </span>
            <span className="history-name">
              <strong>{t.input.symbol}</strong>
              <span>{t.input.question}</span>
            </span>
            <span className="history-meta">
              {modeText(t.input.mode)}
              <small>截至 {t.input.date}</small>
            </span>
            {t.createdAt && (
              <time dateTime={t.createdAt} className="history-created" title="上海时间">
                发起 {localTime.format(new Date(t.createdAt))}
              </time>
            )}
            <span className={`state state-${t.status}`}>
              <span />
              {statusText[t.status]}
            </span>
            <RightOutlined />
          </a>
        ))}
        {!items.length && <p className="blank-state">当前没有研究记录。</p>}
        {more && (
          <button type="button" className="plain-button more" disabled={pending} onClick={onMore}>
            {pending ? "正在读取…" : "读取更早的记录"}
          </button>
        )}
      </div>
    </>
  );
}

function App() {
  const [hash, setHash] = useState(window.location.hash);
  const [items, setItems] = useState<Task[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState("");
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [seed, setSeed] = useState<ResearchInput>();
  const [showMenu, setShowMenu] = useState(false);
  const refreshList = useCallback(() => setRefresh((v) => v + 1), []);
  useEffect(() => {
    const change = () => {
      setHash(window.location.hash);
      setShowMenu(false);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    request<{ tasks: Task[] }>(`${api}?limit=30`, {
      signal: ctrl.signal,
      cache: refresh ? "reload" : "default",
    })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setItems(data.tasks);
        setMore(data.tasks.length === 30);
        setListError("");
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setListError(err.message);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoaded(true);
      });
    return () => ctrl.abort();
  }, [refresh]);
  async function loadMore() {
    setLoadingMore(true);
    try {
      const { tasks } = await request<{ tasks: Task[] }>(`${api}?limit=30&offset=${items.length}`);
      setItems((prev) => [...prev, ...tasks.filter((t) => !prev.some((p) => p.id === t.id))]);
      setMore(tasks.length === 30);
      setListError("");
    } catch (err) {
      setListError(err instanceof Error ? err.message : "读取失败");
    } finally {
      setLoadingMore(false);
    }
  }
  const params = new URLSearchParams(hash.slice(1));
  const view = params.get("view");
  const id = params.get("task") || items[0]?.id || "";
  const page = workspacePage(view, !id && loaded && !listError);
  const tab: TaskView = view === "flow" || view === "report" ? view : "overview";
  const currentTitle = pageTitles[page];
  const activeIds = items
    .filter((t) => t.status === "running" && (page !== "task" || t.id !== id))
    .map((t) => t.id)
    .join(",");
  useEffect(() => {
    if (!activeIds) return;
    const controller = new AbortController();
    const timer = window.setInterval(async () => {
      try {
        const updated = await Promise.all(
          activeIds
            .split(",")
            .map((taskId) => request<Task>(`${api}/${taskId}`, { signal: controller.signal })),
        );
        if (!controller.signal.aborted)
          setItems((list) => list.map((task) => updated.find((t) => t.id === task.id) ?? task));
      } catch {
        /* The next poll retries transient connection failures. */
      }
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeIds]);
  function newTask(input?: ResearchInput) {
    setSeed(input);
    window.location.hash = "view=new";
    setShowMenu(false);
  }
  function created(task: Task) {
    setItems((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
    window.location.hash = taskHref(task.id);
    refreshList();
  }
  return (
    <div className="app-shell">
      <button
        className="skip-link"
        type="button"
        onClick={() => document.getElementById("desk-main")?.focus()}
      >
        跳到主要内容
      </button>
      <aside className={`sidebar${showMenu ? " expanded" : ""}`}>
        <a className="brand" href="#view=overview">
          <span className="brand-mark">
            <BranchesOutlined />
          </span>
          <span>
            TradingAgents<small>A 股投研助手</small>
          </span>
        </a>
        <button
          type="button"
          className="mobile-nav"
          aria-label={showMenu ? "收起导航" : "展开导航"}
          aria-expanded={showMenu}
          aria-controls="side-menu"
          onClick={() => setShowMenu((v) => !v)}
        >
          {showMenu ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
        </button>
        <div className="side-menu" id="side-menu">
          <button type="button" className="create-task" onClick={() => newTask()}>
            <PlusOutlined />
            发起研究
          </button>
          <nav className="navigation" aria-label="工作区">
            <a
              href={id ? taskHref(id) : "#view=overview"}
              aria-current={page === "task" ? "page" : undefined}
            >
              <AppstoreOutlined />
              研究工作台
            </a>
            <a href="#view=history" aria-current={page === "history" ? "page" : undefined}>
              <HistoryOutlined />
              研究记录
            </a>
            <a href="#view=data" aria-current={page === "data" ? "page" : undefined}>
              <DatabaseOutlined />
              投研数据
            </a>
          </nav>
          {items.length > 0 && (
            <section className="recent">
              <h2>最近研究</h2>
              {items.slice(0, 5).map((t) => (
                <a
                  href={taskHref(t.id)}
                  title={t.input.question}
                  key={t.id}
                  aria-current={page === "task" && id === t.id ? "page" : undefined}
                >
                  <span className={`nav-dot dot-${t.status}`} />
                  <span>
                    <b>{t.input.symbol}</b>
                    <small>
                      {t.createdAt ? localTime.format(new Date(t.createdAt)) : t.input.date} ·{" "}
                      {t.input.mode === "offline" ? "离线" : "Tushare"}
                    </small>
                  </span>
                </a>
              ))}
            </section>
          )}
          <div className="sidebar-foot">
            <span className="brand-seed" />
            研究引擎 <strong>v1.0.0</strong>
          </div>
        </div>
      </aside>
      <div className="main-column">
        <header className="topbar">
          <div>
            <AppstoreOutlined />
            <span>工作空间</span>
            <RightOutlined />
            <strong>{currentTitle}</strong>
          </div>
          <span className="topbar-role">
            <span className="tiny-diamond" /> Agent 投研
          </span>
        </header>
        <main id="desk-main" tabIndex={-1} className="desk">
          {listError && (
            <div className="error-note" role="alert">
              研究记录读取失败 · {listError}{" "}
              <button type="button" onClick={refreshList}>
                重试
              </button>
            </div>
          )}
          {page === "history" && (
            <History items={items} more={more} pending={loadingMore} onMore={loadMore} />
          )}
          {page === "data" && (
            <Suspense fallback={<p role="status">正在打开投研数据…</p>}>
              <DatasetExplorer onResearch={newTask} />
            </Suspense>
          )}
          {page === "new" && (
            <>
              <header className="page-title">
                <span className="tile-icon">
                  <SearchOutlined />
                </span>
                <h1>发起研究</h1>
              </header>
              <ResearchForm key={JSON.stringify(seed)} initial={seed} onCreate={created} />
            </>
          )}
          {page === "task" &&
            (id ? (
              <TaskWorkspace key={id} id={id} view={tab} refreshList={refreshList} onRepeat={newTask} />
            ) : (
              !loaded && <p role="status">正在打开工作台…</p>
            ))}
        </main>
      </div>
    </div>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);

import {
  ApartmentOutlined,
  AppstoreOutlined,
  AuditOutlined,
  BarChartOutlined,
  BookOutlined,
  BranchesOutlined,
  CommentOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  HeatMapOutlined,
  HistoryOutlined,
  LineChartOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MonitorOutlined,
  PlusOutlined,
  RightOutlined,
  SearchOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { HistoryPage } from "./HistoryPage";
import { ResearchForm } from "./ResearchForm";
import { SettingsPage } from "./ResearchSettings";
import { TaskWorkspace } from "./TaskWorkspace";
import {
  activeTask,
  api,
  type ResearchInput,
  request,
  type Task,
  taskHref,
  taskView,
  workspacePage,
} from "./task-data";
import "./style.css";

const DatasetExplorer = lazy(() =>
  import("./DatasetExplorer").then(({ DatasetExplorer }) => ({ default: DatasetExplorer })),
);
const ComparisonPage = lazy(() =>
  import("./ComparisonPage").then(({ ComparisonPage }) => ({ default: ComparisonPage })),
);
const MarketPage = lazy(() => import("./MarketPage").then(({ MarketPage }) => ({ default: MarketPage })));
const WorkflowsPage = lazy(() =>
  import("./WorkflowsPage").then(({ WorkflowsPage }) => ({ default: WorkflowsPage })),
);
const ReplayPage = lazy(() => import("./ReplayPage").then((m) => ({ default: m.ReplayPage })));
const PortfolioPage = lazy(() => import("./PortfolioPage").then((m) => ({ default: m.PortfolioPage })));
const RuntimeLogs = lazy(() => import("./RuntimeLogs"));
const MarketMonitor = lazy(() => import("./MarketMonitor"));
const FrameworksPage = lazy(() => import("./frameworks/FrameworksPage"));
const SessionsPage = lazy(() => import("./SessionsPage"));
const ServiceMetricsMonitor = lazy(() => import("./ServiceMetricsMonitor"));
const pageTitles = {
  monitor: "全市场监控驾驶舱",
  frameworks: "研究框架与资料",
  sessions: "研究会话中心",
  "service-metrics": "服务运行监控",
  logs: "运行日志",
  replay: "历史回放与评估",
  portfolio: "交易复盘与组合",
  workflows: "研究工作流",
  breadth: "市场广度",
  rotation: "行业轮动",
  comparison: "相对表现",
  settings: "研究设置",
  data: "投研数据",
  new: "发起研究",
  history: "研究记录",
  task: "研究工作台",
};

const localTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
function App() {
  const [hash, setHash] = useState(window.location.hash);
  const [items, setItems] = useState<Task[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState("");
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
  const params = new URLSearchParams(hash.slice(1));
  const cockpitId=params.get("cockpit"), cockpitDate=params.get("asOf"), cockpitMode=params.get("mode");
  const cockpitSeed:ResearchInput|undefined=cockpitId && /^[0-9a-f]{64}$/.test(cockpitId) && cockpitDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(cockpitDate) && (cockpitMode==="offline"||cockpitMode==="tushare") ?
    {cockpitSnapshotId:cockpitId, mode:cockpitMode, date:cockpitDate, symbol:"A股市场",
     question:"根据本轮驾驶舱快照分析市场广度、量能和账户风险，说明行情覆盖情况并引用证据。"} : undefined;
  const view = params.get("view");
  const id = params.get("task") || items[0]?.id || "";
  const page = workspacePage(view, !id && loaded && !listError);
  const tab = taskView(view);
  const currentTitle = pageTitles[page];
  const hasActiveTasks = items.some((task) => activeTask(task.status));
  useEffect(() => {
    if (!hasActiveTasks) return;
    const timer = window.setInterval(refreshList, 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveTasks, refreshList]);
  function newTask(input?: ResearchInput) {
    setSeed(input);
    window.location.hash = "view=new";
    setShowMenu(false);
  }
  function created(task: Task) {
    setItems((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
    window.location.hash = taskHref(task.id, "studio");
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
            <a href="#view=monitor" aria-current={page === "monitor" ? "page" : undefined}>
              <MonitorOutlined />
              全市场监控驾驶舱
            </a>
            <a href="#view=service-metrics" aria-current={page === "service-metrics" ? "page" : undefined}>
              <DashboardOutlined aria-hidden="true" />
              服务运行监控
            </a>
            <a
              href={id ? taskHref(id) : "#view=overview"}
              aria-current={page === "task" ? "page" : undefined}
            >
              <AppstoreOutlined />
              研究工作台
            </a>
            <a href="#view=sessions" aria-current={page === "sessions" ? "page" : undefined}>
              <CommentOutlined aria-hidden="true" />
              研究会话中心
            </a>
            <a href="#view=history" aria-current={page === "history" ? "page" : undefined}>
              <HistoryOutlined />
              研究记录
            </a>
            <a href="#view=data" aria-current={page === "data" ? "page" : undefined}>
              <DatabaseOutlined />
              投研数据
            </a>
            <a href="#view=comparison" aria-current={page === "comparison" ? "page" : undefined}>
              <LineChartOutlined aria-hidden="true" />
              相对表现
            </a>
            <a href="#view=breadth" aria-current={page === "breadth" ? "page" : undefined}>
              <BarChartOutlined />
              市场广度
            </a>
            <a href="#view=rotation" aria-current={page === "rotation" ? "page" : undefined}>
              <HeatMapOutlined />
              行业轮动
            </a>
            <a href="#view=workflows" aria-current={page === "workflows" ? "page" : undefined}>
              <ApartmentOutlined />
              研究工作流
            </a>
            <a href="#view=frameworks" aria-current={page === "frameworks" ? "page" : undefined}>
              <BranchesOutlined aria-hidden="true" />
              研究框架与资料
            </a>
            <a href="#view=replay" aria-current={page === "replay" ? "page" : undefined}>
              <HistoryOutlined />
              历史回放与评估
            </a>
            <a href="#view=portfolio" aria-current={page === "portfolio" ? "page" : undefined}>
              <AppstoreOutlined />
              交易复盘与组合
            </a>
            <a href="#view=settings" aria-current={page === "settings" ? "page" : undefined}>
              <SettingOutlined />
              研究设置
            </a>
            <a href="#view=logs" aria-current={page === "logs" ? "page" : undefined}>
              <AuditOutlined aria-hidden="true" />
              运行日志
            </a>
            <a href="/guide/" target="_blank" rel="noreferrer">
              <BookOutlined aria-hidden="true" />
              使用手册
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
          {page === "history" && <HistoryPage key={hash} hash={hash} recent={items} />}
          {page === "sessions" && (
            <Suspense fallback={<p role="status">正在打开研究会话…</p>}>
              <SessionsPage hash={hash} onCreate={created} />
            </Suspense>
          )}
          {page === "frameworks" && (
            <Suspense fallback={<p role="status">正在打开研究框架…</p>}>
              <FrameworksPage hash={hash} />
            </Suspense>
          )}
          {page === "monitor" && (
            <Suspense fallback={<p role="status">正在打开全市场监控驾驶舱…</p>}>
              <MarketMonitor key={hash} stock={params.get("symbol")} />
            </Suspense>
          )}
          {page === "service-metrics" && (
            <Suspense fallback={<p role="status">正在打开服务运行监控…</p>}>
              <ServiceMetricsMonitor hash={hash} />
            </Suspense>
          )}
          {page === "replay" && (
            <Suspense fallback={<p role="status">正在打开研究回放…</p>}>
              <ReplayPage hash={hash} />
            </Suspense>
          )}
          {page === "portfolio" && (
            <Suspense fallback={<p role="status">正在打开交易复盘…</p>}>
              <PortfolioPage hash={hash} />
            </Suspense>
          )}
          {page === "settings" && <SettingsPage />}
          {page === "logs" && (
            <Suspense fallback={<p role="status">正在打开运行日志…</p>}>
              <RuntimeLogs />
            </Suspense>
          )}
          {page === "workflows" && (
            <Suspense fallback={<p role="status">正在打开工作流目录…</p>}>
              <WorkflowsPage
                onWorkflow={(workflow) => {
                  setSeed(undefined);
                  window.location.hash = String(new URLSearchParams({ view: "new", workflow }));
                }}
              />
            </Suspense>
          )}
          {(page === "breadth" || page === "rotation") && (
            <Suspense fallback={<p role="status">正在打开市场研究…</p>}>
              <MarketPage key={hash} kind={page} hash={hash} onResearch={newTask} />
            </Suspense>
          )}
          {page === "comparison" && (
            <Suspense fallback={<p role="status">正在打开相对表现…</p>}>
              <ComparisonPage key={hash} hash={hash} onResearch={newTask} />
            </Suspense>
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
              <ResearchForm
                key={JSON.stringify([cockpitSeed ?? seed, params.get("workflow")])}
                initial={cockpitSeed ?? seed}
                initialWorkflowId={params.get("workflow") ?? undefined}
                onCreate={created}
              />
            </>
          )}
          {page === "task" &&
            (id ? (
              <TaskWorkspace
                key={id}
                id={id}
                view={tab}
                evidenceId={params.get("evidence") || undefined}
                refreshList={refreshList}
                onRepeat={newTask}
                onCreate={created}
              />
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

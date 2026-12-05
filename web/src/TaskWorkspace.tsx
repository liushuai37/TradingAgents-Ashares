import { RunMaterialArchive } from "./frameworks/materials/RunMaterialArchive";
import {
  ApartmentOutlined,
  ArrowRightOutlined,
  BarChartOutlined,
  BookOutlined,
  BranchesOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DatabaseOutlined,
  FileTextOutlined,
  FundOutlined,
  LinkOutlined,
  ReloadOutlined,
  RobotOutlined,
} from "@ant-design/icons";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { EventEnvelope } from "../../src/contracts/events";
import type {
  ComparisonSnapshot,
  DatasetSnapshot,
  ExtensionSnapshot,
  MarketSnapshot,
} from "../../src/web/evidence";
import { EvidencePanel } from "./EvidencePanel";
import { RunFrameworkEvidence } from "./frameworks/RunFrameworkEvidence";
import { AutomaticTriggerEvidence } from "./frameworks/AutomaticTriggerEvidence";
import { methodForSeries } from "./method-overlays";
import { ReportPreview, ReportView } from "./ReportView";
import { ResearchFlow } from "./ResearchFlow";
import { TaskConfigSummary } from "./ResearchSettings";
import { reviewLink } from "./review-data";
import { SpecialistEvidence } from "./SpecialistEvidence";
import { sessionHref } from "./session-data";
import { TaskActions } from "./TaskActions";
import {
  datasetHref,
  modeText,
  overviewFacts,
  type ResearchInput,
  statusText,
  type Task,
  type TaskView,
  taskHref,
} from "./task-data";
import { useResearch } from "./useResearch";
import { ExtensionEvidence, WorkflowProgress } from "./WorkflowDetails";

const ResearchStudio = lazy(() =>
  import("./ResearchStudio").then(({ ResearchStudio }) => ({ default: ResearchStudio })),
);
const SnapshotTable = lazy(() =>
  import("./DatasetResults").then(({ DatasetTable }) => ({ default: DatasetTable })),
);
const ComparisonDetail = lazy(() =>
  import("./ComparisonResultView").then(({ ComparisonResultView }) => ({ default: ComparisonResultView })),
);
const MarketDetail = lazy(() =>
  import("./MarketResult").then(({ MarketResult }) => ({ default: MarketResult })),
);

function EvidenceDetail({
  id,
  events,
  table,
  comparison,
  market,
  extension,
  onEvidence,
  close,
  showChart,
}: {
  id: string;
  events: EventEnvelope[];
  table?: DatasetSnapshot;
  comparison?: ComparisonSnapshot;
  market?: MarketSnapshot;
  extension?: ExtensionSnapshot;
  onEvidence: (id: string) => void;
  close: () => void;
  showChart?: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    const trigger = document.activeElement;
    el?.showModal();
    return () => {
      el?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  const returned = events.find((row) => row.event.type === "tool.completed" && row.event.evidence === id);
  const result = returned?.event;
  const tool = result?.type === "tool.completed" ? result : undefined;
  const called =
    tool &&
    returned &&
    events.findLast(
      (row) =>
        row.seq < returned.seq &&
        row.run === returned.run &&
        row.event.type === "tool.called" &&
        row.event.call === tool.call,
    )?.event;
  const rows = tool?.preview?.rows;
  return (
    <dialog ref={dialog} aria-labelledby="evidence-title" className="evidence-dialog" onCancel={close}>
      <div className="dialog-heading">
        <span className="tile-icon">
          <DatabaseOutlined />
        </span>
        <h2 id="evidence-title">证据详情</h2>
        <button type="button" className="icon-button" aria-label="关闭证据详情" onClick={close}>
          <CloseOutlined />
        </button>
      </div>
      <dl className="fact-list">
        <div>
          <dt>证据编号</dt>
          <dd>{id}</dd>
        </div>
        {called?.type === "tool.called" && (
          <div>
            <dt>工具</dt>
            <dd>
              {called.name} · {called.label}
            </dd>
          </div>
        )}
        {(tool?.source || extension?.source) && (
          <div>
            <dt>数据来源</dt>
            <dd>{tool?.source ?? extension?.source}</dd>
          </div>
        )}
        {(tool?.asOf || extension?.asOf) && (
          <div>
            <dt>截至</dt>
            <dd>{tool?.asOf ?? extension?.asOf}</dd>
          </div>
        )}
      </dl>
      {extension ? (
        <ExtensionEvidence item={extension} onEvidence={onEvidence} />
      ) : (
        tool?.summary && <p>{tool.summary}</p>
      )}
      {market && (
        <Suspense fallback={<p role="status">正在打开市场证据…</p>}>
          <MarketDetail market={market.market} />
        </Suspense>
      )}
      {comparison && (
        <Suspense fallback={<p role="status">正在打开相对表现快照…</p>}>
          <ComparisonDetail comparison={comparison.comparison} />
        </Suspense>
      )}
      {table ? (
        <>
          <p>{table.description}</p>
          <Suspense fallback={<p role="status">正在打开证据明细…</p>}>
            <SnapshotTable
              result={table}
              captionText={`${table.label} · ${table.from} 至 ${table.asOf} · 本次返回 ${table.rows.length} 行${table.truncated ? "（部分结果）" : ""}`}
            />
          </Suspense>
          <a className="plain-button" href={datasetHref(table)}>
            <DatabaseOutlined /> 按此条件查询
          </a>
        </>
      ) : !market && !comparison && !extension && rows?.length ? (
        <div className="preview-scroll">
          <table>
            <caption>工具返回预览</caption>
            <tbody>
              {rows.map((row, i) => (
                <tr key={JSON.stringify([i, row])}>
                  {row.map((cell, j) => (
                    <td key={JSON.stringify([j, cell])}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !tool && !extension && <p className="muted">该引用在已保存的事件中没有工具返回预览。</p>
      )}
      {showChart && (
        <button className="primary" type="button" onClick={() => showChart(id)}>
          <BarChartOutlined />
          定位行情图表
        </button>
      )}
    </dialog>
  );
}

export function TaskWorkspace({
  id,
  view,
  evidenceId,
  refreshList,
  onRepeat,
  onCreate,
}: {
  id: string;
  view: TaskView;
  evidenceId?: string;
  refreshList: () => void;
  onRepeat: (input: ResearchInput) => void;
  onCreate: (task: Task) => void;
}) {
  const {
    task,
    updateTask,
    events,
    series,
    tables,
    comparisons,
    markets,
    extensions,
    report,
    connection,
    error,
    reportError,
    seriesError,
    retry,
  } = useResearch(id, refreshList);
  const [detail, setDetail] = useState("");
  const linkedEvidence = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!evidenceId) {
      linkedEvidence.current = undefined;
      return;
    }
    if (linkedEvidence.current !== evidenceId && events.some(({ event }) =>
      event.type === "tool.completed" && event.evidence === evidenceId)) {
      linkedEvidence.current = evidenceId;
      setDetail(evidenceId);
    }
  }, [events, evidenceId]);
  const [selected, setSelected] = useState<string>();
  const chartRegion = useRef<HTMLDivElement>(null);
  const wantsChartFocus = useRef(false);
  const facts = useMemo(() => overviewFacts(events), [events]);
  useEffect(() => {
    if (view === "overview" && !detail && selected && wantsChartFocus.current) {
      chartRegion.current?.focus({ preventScroll: true });
      chartRegion.current?.scrollIntoView({ block: "center" });
      wantsChartFocus.current = false;
    }
  }, [view, selected, detail]);
  function showChart(evidence: string) {
    wantsChartFocus.current = true;
    setSelected(evidence);
    setDetail("");
    if (view !== "overview") window.location.hash = taskHref(id);
  }
  const extension = extensions.find((item) => item.evidence === detail);
  const chartEvidence = series.find(
    (s) => s.evidence === detail || (extension && methodForSeries(extension, s)),
  )?.evidence;
  if (error && !task)
    return (
      <section className="paper blank-state">
        <h1>任务读取失败</h1>
        <p>{error}</p>
        <button type="button" className="plain-button" onClick={retry}>
          重新读取
        </button>
      </section>
    );
  if (!task)
    return (
      <p className="loading-note" role="status">
        正在读取研究任务…
      </p>
    );
  const info = task.input;
  const { automaticEventId, ...manualInput } = info;
  const question = info.question || "原问题未记录";
  const completedAt = events.findLast(({ event }) => event.type === "turn.completed")?.ts;
  const endedWithoutReport = task.status === "failed" || task.status === "cancelled";
  const firstParagraph = report?.parts.find((part) => part.kind === "paragraph");
  const tabs = [
    ["overview", "研究概览", FundOutlined],
    ["studio", "像素研究室", RobotOutlined],
    ["flow", "执行轨迹", BranchesOutlined],
    ["report", "研究报告", FileTextOutlined],
  ] as const;
  return (
    <>
      <section className="task-banner">
        <div className="banner-graphic" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="banner-flags">
          <span className={`state state-${task.status}`}>
            <span />
            {statusText[task.status]}
          </span>
          <b>{info.symbol}</b>
          <span>{modeText(info.mode)}</span>
          {task.config?.workflow && (
            <span>
              {task.config.workflow.label} · v{task.config.workflow.version}
            </span>
          )}
        </div>
        <div className="banner-title">
          <h1>{question.length > 100 ? `${question.slice(0, 100)}…` : question}</h1>
        </div>
        {question.length > 100 && (
          <details className="full-question">
            <summary>完整研究问题</summary>
            <p>{info.question}</p>
          </details>
        )}
        <div className="banner-meta">
          <span>
            <CalendarOutlined /> 数据截止 {info.date}
          </span>
          {report && (
            <span>
              <RobotOutlined /> {report.model}
            </span>
          )}
          <button
            type="button"
            className="repeat-button"
            onClick={() => onRepeat({ ...manualInput, workflowId: info.workflowId ?? task.config?.workflow?.id })}
          >
            <ReloadOutlined />
            复用研究条件
          </button>
          <TaskActions task={task} onCreate={onCreate} onUpdate={updateTask} />
          {task.sessionId && (
            <a className="repeat-button" href={sessionHref({ session: task.sessionId })}>
              所属研究会话{task.runNumber ? ` · 第 ${task.runNumber} 轮` : ""}
            </a>
          )}
          {view === "report" && info.cockpitSnapshotId && info.mode && info.date && (
            <a className="repeat-button" href={"#"+new URLSearchParams({view:"monitor",
              snapshot:info.cockpitSnapshotId, mode:info.mode, asOf:info.date})}>查看本轮驾驶舱快照</a>
          )}
          {view === "report" && task.sessionId && completedAt && info.date && info.symbol !== "A股市场" && (
            <a
              className="repeat-button"
              href={sessionHref({ session: task.sessionId, asOf: info.date, knownAt: completedAt })}
            >
              报告生成时已知的持仓
            </a>
          )}
          {task.status === "succeeded" && (
            <a className="repeat-button" href={reviewLink("replay", { task: task.id })}>
              回放与评估
            </a>
          )}
          {task.status === "succeeded" && info.symbol !== "A股市场" && (
            <a className="repeat-button" href={reviewLink("portfolio", { task: task.id, mode: info.mode })}>
              记录人工成交
            </a>
          )}
          {info.mode === "tushare" && (
            <a
              className="repeat-button"
              href={
                info.symbol === "A股市场"
                  ? `#view=${markets[0]?.market.kind ?? "breadth"}&mode=${info.mode}&asOf=${info.date}`
                  : datasetHref({ dataset: "daily", symbol: info.symbol, asOf: info.date })
              }
            >
              <DatabaseOutlined /> {info.symbol === "A股市场" ? "查询市场数据" : "查询标的数据"}
            </a>
          )}
        </div>
        <TaskConfigSummary config={task.config} />
      </section>
      <nav className="view-nav" aria-label="本次研究视图">
        {tabs.map(([key, label, Icon]) => (
          <a key={key} href={taskHref(id, key)} aria-current={key === view ? "page" : undefined}>
            <Icon />
            {label}
          </a>
        ))}
      </nav>
      {(connection || error) && (
        <p role="status" className="signal-note">
          {error || connection}
        </p>
      )}
      {task.error && view !== "studio" && (
        <p role="alert" className="error-note">
          {task.error}
        </p>
      )}
      {view === "overview" && (
        <>
          <div className="facts-strip">
            {[
              { label: "Agent 运行", value: facts.agents, unit: "次", icon: <ApartmentOutlined /> },
              { label: "工具调用", value: facts.tools, unit: "次", icon: <BranchesOutlined /> },
              { label: "已记录证据", value: facts.evidence, unit: "份", icon: <DatabaseOutlined /> },
              {
                label: "研究用时",
                value:
                  facts.durationMs === undefined
                    ? "—"
                    : (facts.durationMs / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 }),
                unit: facts.durationMs === undefined ? "" : "秒",
                icon: <ClockCircleOutlined />,
              },
            ].map((f) => (
              <div key={f.label}>
                <span className="metric-icon">{f.icon}</span>
                <div>
                  <span className="metric-name">{f.label}</span>
                  <strong>
                    {f.value}
                    <small>{f.unit}</small>
                  </strong>
                </div>
              </div>
            ))}
          </div>
          <div className="overview-grid">
            <div ref={chartRegion} tabIndex={-1} className="chart-region">
              {seriesError ? (
                <div className="paper blank-state">
                  <h2>行情证据读取失败</h2>
                  <p>{seriesError}</p>
                  <button type="button" onClick={retry}>
                    重新读取
                  </button>
                </div>
              ) : (
                <>
                  {markets.length > 0 && (
                    <Suspense fallback={<p role="status">正在打开市场证据…</p>}>
                      {markets.map((item) => (
                        <section key={item.evidence} className="paper comparison-output">
                          <MarketDetail market={item.market} />
                        </section>
                      ))}
                    </Suspense>
                  )}
                  {(series.length > 0 || !markets.length) && (
                    <EvidencePanel
                      researchId={id}
                      series={series}
                      selectedEvidence={selected}
                      onSelect={setSelected}
                      extensions={extensions}
                      onEvidence={setDetail}
                    />
                  )}
                  {extensions
                    .filter((item) =>
                      ["analyze_chan", "analyze_dragon", "evaluate_market_method"].includes(item.tool),
                    )
                    .map((item) => (
                      <section className="paper specialist-output" key={item.evidence}>
                        <SpecialistEvidence item={item} onEvidence={setDetail} />
                        <button
                          type="button"
                          className="workflow-evidence"
                          onClick={() => setDetail(item.evidence)}
                        >
                          核对来源 {item.evidence}
                        </button>
                      </section>
                    ))}
                </>
              )}
            </div>
            <aside className="paper findings">
              <div className="block-head">
                <span className="tile-icon">
                  <BookOutlined />
                </span>
                <h2>研究摘要</h2>
              </div>
              {report ? (
                <>
                  <h3>{report.title}</h3>
                  <p className="abstract">
                    {firstParagraph?.kind === "paragraph" ? (
                      <ReportPreview
                        runs={firstParagraph.runs}
                        sources={facts.sources}
                        onEvidence={setDetail}
                      />
                    ) : (
                      "完整研究结果见报告正文。"
                    )}
                  </p>
                  <a className="text-action" href={taskHref(id, "report")}>
                    阅读完整报告 <ArrowRightOutlined />
                  </a>
                </>
              ) : (
                <p className="muted">
                  {reportError ||
                    (endedWithoutReport ? "本次任务未生成报告。" : "报告完成后将在这里显示摘要。")}
                </p>
              )}
              <div className="source-list">
                <h3>
                  <LinkOutlined /> 报告引用 <small>{facts.sources.length}</small>
                </h3>
                {facts.sources.slice(0, 3).map((s) => (
                  <button type="button" key={s.id} onClick={() => setDetail(s.id)}>
                    <b>[{s.n}]</b>
                    <span>
                      {s.source}
                      <small>{s.label}</small>
                    </span>
                    <ArrowRightOutlined />
                  </button>
                ))}
                {facts.sources.length > 3 && (
                  <a className="text-action" href={taskHref(id, "report")}>
                    查看全部引用
                  </a>
                )}
                {!facts.sources.length && <p className="muted">暂无已编号的来源。</p>}
              </div>
            </aside>
          </div>
        </>
      )}
      {view === "studio" && (
        <Suspense
          fallback={
            <p role="status" className="loading-note">
              正在打开像素研究室…
            </p>
          }
        >
          <ResearchStudio task={task} events={events} reportReady={Boolean(report)} onEvidence={setDetail} />
        </Suspense>
      )}
      {view === "flow" && task.config?.workflow && (
        <WorkflowProgress
          workflow={task.config.workflow}
          status={task.status}
          events={events}
          onEvidence={setDetail}
        />
      )}
      {(view === "overview" || view === "flow") && (
        <ResearchFlow events={events} status={task.status} onEvidence={setDetail} />
      )}
      {view === "report" &&
        (report ? (
          <ReportView
            report={report}
            sources={facts.sources}
            taskId={id}
            cutoff={task.input.date}
            archivedChan={
              task.config?.workflow?.id === "chan-theory" && task.config.workflow.version === "1.0.0"
            }
            series={series}
            onEvidence={setDetail}
          />
        ) : (
          <div className="paper blank-state">
            <span className="tile-icon">
              <FileTextOutlined />
            </span>
            <h2>
              {endedWithoutReport ? "本次研究未生成报告" : reportError ? "报告读取失败" : "等待研究报告"}
            </h2>
            <p>
              {reportError ||
                (endedWithoutReport ? "可在执行轨迹中查看已记录的进度。" : "报告生成后会在这里自动显示。")}
            </p>
            {reportError ? (
              <button type="button" onClick={retry}>
                重新读取
              </button>
            ) : (
              <a href={taskHref(id, "flow")}>查看执行轨迹</a>
            )}
          </div>
        ))}
      {(view === "report" || view === "overview") && task.sessionId && automaticEventId && (
        <AutomaticTriggerEvidence sessionId={task.sessionId} runId={task.id} eventId={automaticEventId}
          asOf={info.date} mode={info.mode} symbol={info.symbol} />
      )}
      {view === "report" && task.sessionId && <RunMaterialArchive sid={task.sessionId} rid={id} />}
      {view === "report" && report && (
        <RunFrameworkEvidence
          key={id}
          sessionId={task.sessionId}
          runId={id}
          symbol={info.symbol}
          cutoff={info.date}
        />
      )}
      {detail && (
        <EvidenceDetail
          id={detail}
          events={events}
          table={tables.find((t) => t.evidence === detail)}
          comparison={comparisons.find((c) => c.evidence === detail)}
          market={markets.find((item) => item.evidence === detail)}
          extension={extension}
          onEvidence={setDetail}
          close={() => setDetail("")}
          showChart={chartEvidence ? () => showChart(chartEvidence) : undefined}
        />
      )}
    </>
  );
}

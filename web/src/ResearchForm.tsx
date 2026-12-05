import {
  ArrowRightOutlined,
  CalendarOutlined,
  ExperimentOutlined,
  FundOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { InstrumentPicker } from "./InstrumentPicker";
import { FrameworkSelection } from "./frameworks/StockFrameworkInstances";
import { lastSymbol, rememberSymbol } from "./instrument-selection";
import { ResearchParameters, useConsoleSettings } from "./ResearchSettings";
import { depthSteps, submissionIntent } from "./research-config";
import { api, modeText, type ResearchInput, request, sample, type Task } from "./task-data";
import { useWorkflows, WorkflowExtensions } from "./WorkflowExtensions";
import { selectWorkflow, workflowRestriction } from "./workflow-data";

export function ResearchForm({
  initial,
  initialWorkflowId,
  onCreate,
}: {
  initial?: ResearchInput;
  initialWorkflowId?: string;
  onCreate: (task: Task) => void;
}) {
  const [input, setInput] = useState<ResearchInput>(() =>
    initialWorkflowId ? { ...sample, workflowId: initialWorkflowId } : (initial ?? sample),
  );
  const marketScope = input.symbol === "A股市场";
  const pinned = Boolean(input.comparisonId || input.marketId || input.cockpitSnapshotId);
  const { settings, error: settingsError, retry } = useConsoleSettings();
  const { data: catalog, error: catalogError, retry: loadCatalog } = useWorkflows();
  const selectedId = input.workflowId ?? "general";
  const [selection, setSelection] = useState({symbol: input.symbol, ids: input.frameworkInstanceIds ?? []});
  const selectedFrameworks = selectedId === "general" && !marketScope && selection.symbol === input.symbol
    ? selection.ids : [];
  const workflow = catalog?.workflows.find((flow) => flow.id === selectedId);
  const steps =
    input.mode === "tushare" && settings
      ? depthSteps(settings, input.depth ?? settings.defaults.defaultDepth)
      : undefined;
  const workflowIssue = workflow
    ? workflowRestriction(workflow, input, steps)
    : selectedId !== "general" && (catalog || catalogError)
      ? "此工作流暂不可用。请重新读取目录或选择通用研究。"
      : "";
  const validating = selectedId !== "general" && !catalog && !catalogError;
  const choseMode = useRef(false);
  const editedSymbol = useRef(false);
  const appliedPreset = useRef(false);
  useEffect(() => {
    if (!workflow || !initialWorkflowId || appliedPreset.current) return;
    appliedPreset.current = true;
    if (!editedSymbol.current) setInput((current) => selectWorkflow(current, workflow));
  }, [workflow, initialWorkflowId]);
  const lastIntent = useRef<ReturnType<typeof submissionIntent>>(undefined);
  useEffect(() => {
    if (!settings || initial || choseMode.current) return;
    choseMode.current = true;
    if (settings.defaults.defaultMode === "tushare") {
      setInput((current) => ({
        ...current,
        mode: "tushare",
        symbol:
          editedSymbol.current || current.symbol === "A股市场"
            ? current.symbol
            : (lastSymbol("stock") ?? current.symbol),
      }));
    }
  }, [initial, settings]);
  const offlineSymbol = useRef(initial?.mode === "offline" ? initial.symbol : sample.symbol);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const profile = input.modelProfile || settings?.defaults.defaultModel || settings?.serverModel;
  const missingModel = settings && !settings.profiles.includes(profile ?? "");
  const unavailable = input.mode === "tushare" && (!settings?.tushareConfigured || missingModel);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pending || validating || workflowIssue) return;
    choseMode.current = true;
    setPending(true);
    setError("");
    try {
      const intent = submissionIntent({...input, frameworkInstanceIds: selectedFrameworks}, lastIntent.current);
      lastIntent.current = intent;
      const task = await request<Task>(api, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key },
        body: intent.body,
      });
      lastIntent.current = undefined;
      onCreate(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建任务失败");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="author-grid">
      <section className="paper form-paper">
        <header className="block-head">
          <span className="tile-icon">
            <SearchOutlined />
          </span>
          <h2>研究问题</h2>
        </header>
        <form className="research-form" onSubmit={submit}>
          <label htmlFor="question">希望 Agent 查证什么？</label>
          <textarea
            required
            maxLength={2000}
            id="question"
            rows={3}
            value={input.question}
            onChange={(e) => setInput({ ...input, question: e.target.value })}
          />
          <label htmlFor="research-scope">研究范围</label>
          <select
            id="research-scope"
            disabled={pinned}
            value={marketScope ? "market" : "stock"}
            onChange={(e) => {
              const market = e.target.value === "market";
              editedSymbol.current = true;
              const defaultQuestion = "请分析近期 A 股市场广度、涨跌家数和成交情况，并引用证据。";
              setInput({
                ...input,
                symbol: market
                  ? "A股市场"
                  : input.mode === "offline"
                    ? sample.symbol
                    : (lastSymbol("stock") ?? sample.symbol),
                question:
                  market && input.question === sample.question
                    ? defaultQuestion
                    : !market && input.question === defaultQuestion
                      ? sample.question
                      : input.question,
              });
            }}
          >
            <option value="stock">个股</option>
            <option value="market">A 股市场</option>
          </select>
          <label htmlFor="research-workflow">研究工作流</label>
          <select
            id="research-workflow"
            value={selectedId}
            aria-describedby="workflow-help"
            onChange={(e) => {
              const choice = catalog?.workflows.find((flow) => flow.id === e.target.value);
              if (choice) setInput(selectWorkflow(input, choice));
            }}
          >
            {!catalog && <option value="general">通用研究</option>}
            {!workflow && selectedId !== "general" && <option value={selectedId}>{selectedId}</option>}
            {catalog?.workflows.map((flow) => (
              <option key={flow.id} value={flow.id}>
                {flow.label}
              </option>
            ))}
          </select>
          <p id="workflow-help" className={workflowIssue ? "error-note" : "muted"} aria-live="polite">
            {workflowIssue ||
              workflow?.description ||
              (catalogError ? "可继续使用通用研究。" : "正在读取工作流…")}{" "}
          </p>
          {catalogError && (
            <p role="status" className="error-note">
              工作流目录读取失败 · {catalogError}{" "}
              <button type="button" onClick={loadCatalog}>
                重新读取
              </button>
            </p>
          )}
          <div className="form-pair">
            {marketScope ? null : input.mode === "tushare" && !input.comparisonId ? (
              <InstrumentPicker
                id="research-symbol"
                label="研究股票"
                kind="stock"
                required
                value={input.symbol}
                onChange={(symbol) => {
                  rememberSymbol("stock", symbol);
                  setInput({ ...input, symbol });
                }}
              />
            ) : (
              <label>
                证券代码
                <input
                  required
                  readOnly={Boolean(input.comparisonId)}
                  pattern={String.raw`[0-9]{6}\.(SH|SZ|BJ)`}
                  title="六位证券代码及交易所后缀，例如 600519.SH"
                  value={input.symbol}
                  onChange={(e) => {
                    editedSymbol.current = true;
                    offlineSymbol.current = e.target.value.toUpperCase();
                    setInput({ ...input, symbol: offlineSymbol.current });
                  }}
                />
              </label>
            )}
            <label>
              数据截止日
              <input
                type="date"
                readOnly={pinned}
                required
                value={input.date}
                onChange={(e) => setInput({ ...input, date: e.target.value })}
              />
            </label>
          </div>
          {selectedId === "general" && !marketScope &&
            <FrameworkSelection symbol={input.symbol} ids={selectedFrameworks}
              onChange={(ids) => setSelection({symbol: input.symbol, ids})}/>}
          <fieldset disabled={pinned}>
            <legend>行情来源</legend>
            <div className="source-options">
              {(["offline", "tushare"] as const).map((mode) => (
                <label key={mode} className={input.mode === mode ? "source-option active" : "source-option"}>
                  <input
                    type="radio"
                    name="mode"
                    value={mode}
                    checked={input.mode === mode}
                    onClick={() => {
                      choseMode.current = true;
                    }}
                    onChange={() => {
                      choseMode.current = true;
                      if (!marketScope && input.mode === "offline") offlineSymbol.current = input.symbol;
                      else if (!marketScope) rememberSymbol("stock", input.symbol);
                      setInput({
                        ...input,
                        mode,
                        symbol: marketScope
                          ? "A股市场"
                          : mode === "offline"
                            ? offlineSymbol.current
                            : (lastSymbol("stock") ?? input.symbol),
                      });
                    }}
                  />
                  {mode === "offline" ? <ExperimentOutlined /> : <FundOutlined />} {modeText(mode)}
                </label>
              ))}
            </div>
          </fieldset>
          {pinned && (
            <p className="muted">
                此任务引用已保存的{input.cockpitSnapshotId ? "驾驶舱" : input.marketId ? "市场研究" : "相对表现"}快照，截止日和来源已固定。{" "}
              <button
                type="button"
                className="plain-button"
                onClick={() => {
                    const { comparisonId: _id, marketId: _marketId, cockpitSnapshotId: _cockpitId, ...remaining } = input;
                  setInput(remaining);
                }}
              >
                解除快照绑定
              </button>
            </p>
          )}
          <p className="muted">
            {marketScope
              ? "研究可查询市场广度或申万一级行业轮动。离线演示可使用 2026-11-16 至 2026-11-20 的合成样本。"
              : input.mode === "offline"
                ? ["chan-theory", "dragon-tiger"].includes(selectedId)
                  ? "专项离线样本为 600519.SH 的合成日线。使用截止日 2026-11-20 可查看结构、披露及其确认日期。"
                  : "离线样本覆盖 600519.SH，日期为 2026-11-16 至 2026-11-20。可查看日线，也可提问“个股跑赢食品饮料行业和沪深300了吗？”"
                : "Agent 可按问题查询截至所选日期的行情、估值、财务、资金、股东及指数数据，并在报告中引用明细。"}
          </p>
          {input.mode === "tushare" &&
            (settings ? (
              <ResearchParameters settings={settings} input={input} change={setInput} />
            ) : settingsError ? (
              <p role="alert" className="error-note">
                {settingsError}{" "}
                <button type="button" onClick={retry}>
                  重新读取研究参数
                </button>
              </p>
            ) : (
              <p role="status">正在读取研究参数…</p>
            ))}
          {unavailable && settings && (
            <p className="error-note" role="status">
              {settings.tushareConfigured
                ? "请选择服务端已配置的研究模型。"
                : "服务端尚未配置 Tushare 凭据。"}{" "}
              <a href="#view=settings">查看研究设置</a>
            </p>
          )}
          {error && (
            <p role="alert" className="error-note">
              {error}
            </p>
          )}
          <button
            type="submit"
            className="primary"
            disabled={
              pending || validating || unavailable || Boolean(workflowIssue) || !input.question.trim()
            }
          >
            {pending ? "正在发起…" : "发起研究"}
            <ArrowRightOutlined />
          </button>
        </form>
      </section>
      <aside className="author-note paper">
        <span className="tile-icon">
          <CalendarOutlined />
        </span>
        <h2>本次研究范围</h2>
        <dl className="fact-list">
          <div>
            <dt>{marketScope ? "范围" : "证券"}</dt>
            <dd>{input.symbol || "待填写"}</dd>
          </div>
          <div>
            <dt>截至</dt>
            <dd>{input.date || "待填写"}</dd>
          </div>
          <div>
            <dt>来源</dt>
            <dd>{modeText(input.mode)}</dd>
          </div>
        </dl>
        {workflow && (
          <>
            <h3>
              {workflow.label} <small>v{workflow.version}</small>
            </h3>
            <ol className="workflow-sidebar-nodes">
              {workflow.nodes.map((node) => (
                <li key={node.id}>{node.label}</li>
              ))}
            </ol>
            {catalog && <WorkflowExtensions workflow={workflow} catalog={catalog} />}
          </>
        )}
      </aside>
    </div>
  );
}

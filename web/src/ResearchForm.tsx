import {
  ArrowRightOutlined,
  CalendarOutlined,
  ExperimentOutlined,
  FundOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { InstrumentPicker } from "./InstrumentPicker";
import { lastSymbol, rememberSymbol } from "./instrument-selection";
import { ResearchParameters, useConsoleSettings } from "./ResearchSettings";
import { submissionIntent } from "./research-config";
import { api, modeText, type ResearchInput, request, sample, type Task } from "./task-data";

export function ResearchForm({
  initial,
  onCreate,
}: {
  initial?: ResearchInput;
  onCreate: (task: Task) => void;
}) {
  const [input, setInput] = useState(initial ?? sample);
  const { settings, error: settingsError, retry } = useConsoleSettings();
  const choseMode = useRef(false);
  const editedSymbol = useRef(false);
  const lastIntent = useRef<ReturnType<typeof submissionIntent>>(undefined);
  useEffect(() => {
    if (!settings || initial || choseMode.current) return;
    choseMode.current = true;
    if (settings.defaults.defaultMode === "tushare") {
      setInput((current) => ({
        ...current,
        mode: "tushare",
        symbol: editedSymbol.current ? current.symbol : (lastSymbol("stock") ?? current.symbol),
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
    if (pending) return;
    choseMode.current = true;
    setPending(true);
    setError("");
    try {
      const intent = submissionIntent(input, lastIntent.current);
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
          <div className="form-pair">
            {input.mode === "tushare" && !input.comparisonId ? (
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
                readOnly={Boolean(input.comparisonId)}
                required
                value={input.date}
                onChange={(e) => setInput({ ...input, date: e.target.value })}
              />
            </label>
          </div>
          <fieldset disabled={Boolean(input.comparisonId)}>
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
                      if (input.mode === "offline") offlineSymbol.current = input.symbol;
                      else rememberSymbol("stock", input.symbol);
                      setInput({
                        ...input,
                        mode,
                        symbol:
                          mode === "offline" ? offlineSymbol.current : (lastSymbol("stock") ?? input.symbol),
                      });
                    }}
                  />
                  {mode === "offline" ? <ExperimentOutlined /> : <FundOutlined />} {modeText(mode)}
                </label>
              ))}
            </div>
          </fieldset>
          {input.comparisonId && (
            <p className="muted">
              此任务引用已保存的相对表现快照，标的、截止日和来源已固定。{" "}
              <button
                type="button"
                className="plain-button"
                onClick={() => {
                  const { comparisonId: _id, ...remaining } = input;
                  setInput(remaining);
                }}
              >
                解除快照绑定
              </button>
            </p>
          )}
          <p className="muted">
            {input.mode === "offline"
              ? "离线样本覆盖 600519.SH，日期为 2026-11-16 至 2026-11-20。可查看日线，也可提问“个股跑赢食品饮料行业和沪深300了吗？”"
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
            disabled={pending || unavailable || !input.question.trim()}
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
            <dt>证券</dt>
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
        <p>运行后可沿 Agent 的工具调用查看原始行情，并从报告引用回到对应证据。</p>
      </aside>
    </div>
  );
}

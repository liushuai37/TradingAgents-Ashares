import {
  ArrowRightOutlined,
  CalendarOutlined,
  ExperimentOutlined,
  FundOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { type FormEvent, useRef, useState } from "react";
import { InstrumentPicker } from "./InstrumentPicker";
import { lastSymbol, rememberSymbol } from "./instrument-selection";
import { api, modeText, type ResearchInput, request, sample, type Task } from "./task-data";

export function ResearchForm({
  initial,
  onCreate,
}: {
  initial?: ResearchInput;
  onCreate: (task: Task) => void;
}) {
  const [input, setInput] = useState(initial ?? sample);
  const offlineSymbol = useRef(initial?.mode === "offline" ? initial.symbol : sample.symbol);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const task = await request<Task>(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...input,
          symbol: input.symbol.trim().toUpperCase(),
          question: input.question.trim(),
        }),
      });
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
            {input.mode === "tushare" ? (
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
                  pattern={String.raw`[0-9]{6}\.(SH|SZ|BJ)`}
                  title="六位证券代码及交易所后缀，例如 600519.SH"
                  value={input.symbol}
                  onChange={(e) => setInput({ ...input, symbol: e.target.value.toUpperCase() })}
                />
              </label>
            )}
            <label>
              数据截止日
              <input
                type="date"
                required
                value={input.date}
                onChange={(e) => setInput({ ...input, date: e.target.value })}
              />
            </label>
          </div>
          <fieldset>
            <legend>行情来源</legend>
            <div className="source-options">
              {(["offline", "tushare"] as const).map((mode) => (
                <label key={mode} className={input.mode === mode ? "source-option active" : "source-option"}>
                  <input
                    type="radio"
                    name="mode"
                    value={mode}
                    checked={input.mode === mode}
                    onChange={() => {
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
          <p className="muted">
            {input.mode === "offline"
              ? "合成样本覆盖 600519.SH，日期为 2026-11-16 至 2026-11-20。离线模型按固定方法汇总日线。"
              : "Agent 可按问题查询截至所选日期的行情、估值、财务、资金、股东及指数数据，并在报告中引用明细。"}
          </p>
          {error && (
            <p role="alert" className="error-note">
              {error}
            </p>
          )}
          <button type="submit" className="primary" disabled={pending || !input.question.trim()}>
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

import { ArrowRightOutlined, LineChartOutlined } from "@ant-design/icons";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { addDays, earlierDate, isCalendarDate } from "../../src/contracts/dates";
import type { ComparisonQuery } from "../../src/data/ashares/comparison";
import { ComparisonResultView } from "./ComparisonResultView";
import {
  comparisonDraft,
  comparisonPath,
  comparisonResearch,
  type SavedComparison,
} from "./comparison-query";
import { shanghaiToday } from "./dataset-query";
import { InstrumentPicker } from "./InstrumentPicker";
import { rememberSymbol } from "./instrument-selection";
import { type ResearchInput, request } from "./task-data";
import "./dataset-explorer.css";

const instruments = [
  { key: "symbol", kind: "stock", label: "研究股票" },
  { key: "industry", kind: "industry", label: "行业基准（可选）" },
  { key: "benchmark", kind: "index", label: "市场基准" },
] as const;

export function ComparisonPage({
  onResearch,
  hash = "",
}: {
  onResearch: (draft: ResearchInput) => void;
  hash?: string;
}) {
  const today = shanghaiToday();
  const [draft, setDraft] = useState<ComparisonQuery>(() => {
    const params = new URLSearchParams(hash.slice(1));
    return comparisonDraft(params.get("mode") === "tushare" ? "tushare" : "offline", today, params);
  });
  const [saved, setSaved] = useState<SavedComparison>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const offline = draft.mode === "offline";
  function edit<K extends keyof ComparisonQuery>(key: K, value: ComparisonQuery[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }
  function changeMode(mode: ComparisonQuery["mode"]) {
    controller.current?.abort();
    setPending(false);
    setError("");
    setSaved(undefined);
    setDraft(comparisonDraft(mode, today));
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setPending(true);
    setError("");
    setSaved(undefined);
    try {
      const result = await request<SavedComparison>(comparisonPath(draft), {
        signal: current.signal,
        cache: "no-store",
      });
      if (current.signal.aborted) return;
      setSaved(result);
      if (result.comparison.query.mode === "tushare") {
        rememberSymbol("stock", result.comparison.query.symbol);
        rememberSymbol("index", result.comparison.query.benchmark);
        if (result.comparison.query.industry) rememberSymbol("industry", result.comparison.query.industry);
      }
    } catch (e) {
      if (!current.signal.aborted) setError(e instanceof Error ? e.message : "对比查询失败，请重新查询。");
    } finally {
      if (!current.signal.aborted) setPending(false);
    }
  }
  const maxEnd = isCalendarDate(draft.from) ? earlierDate(today, addDays(draft.from, 365)) : today;
  return (
    <div className="comparison-page">
      <header className="page-title">
        <span className="tile-icon">
          <LineChartOutlined aria-hidden="true" />
        </span>
        <h1>相对表现</h1>
      </header>
      <section className="paper comparison-query">
        <form className="comparison-form" onSubmit={submit}>
          <div className="comparison-fields">
            <div className="dataset-field">
              <label htmlFor="cmp-mode">数据来源</label>
              <select
                id="cmp-mode"
                value={draft.mode}
                onChange={(e) => changeMode(e.target.value as ComparisonQuery["mode"])}
              >
                <option value="offline">离线合成样本</option>
                <option value="tushare">Tushare Pro</option>
              </select>
            </div>
            {instruments.map(({ key, kind, label }) => (
              <div key={key} className="dataset-field">
                {offline ? (
                  <>
                    <label htmlFor={`cmp-${key}`}>{label}</label>
                    <input id={`cmp-${key}`} value={draft[key] ?? "按样本行业归属"} readOnly />
                  </>
                ) : (
                  <InstrumentPicker
                    id={`cmp-${key}`}
                    label={label}
                    kind={kind}
                    value={draft[key] ?? ""}
                    required={key !== "industry"}
                    onChange={(v) => edit(key, v)}
                  />
                )}
              </div>
            ))}
          </div>
          <div className="comparison-fields">
            <div className="dataset-field">
              <label htmlFor="cmp-from">起始日期</label>
              <input
                id="cmp-from"
                type="date"
                required
                min={offline ? "2026-11-16" : undefined}
                max={draft.asOf || today}
                value={draft.from}
                onChange={(e) => edit("from", e.target.value)}
              />
            </div>
            <div className="dataset-field">
              <label htmlFor="cmp-end">截止日期</label>
              <input
                id="cmp-end"
                type="date"
                required
                min={draft.from}
                max={offline ? "2026-11-20" : maxEnd}
                value={draft.asOf}
                onChange={(e) => edit("asOf", e.target.value)}
              />
            </div>
          </div>
          <div className="dataset-actions">
            <button type="submit" className="primary" disabled={pending}>
              {pending ? "正在比较…" : "比较区间表现"}
            </button>
            <small>
              {offline
                ? "合成样本覆盖 2026-11-16 至 2026-11-20。"
                : "行业基准留空时查询历史归属。区间最长 366 个自然日。"}
            </small>
          </div>
        </form>
        {error && (
          <p className="error-note" role="alert">
            {error}
          </p>
        )}
      </section>
      {saved && (
        <section className="paper comparison-output">
          <ComparisonResultView comparison={saved.comparison} />
          <div className="dataset-research-action">
            <button
              type="button"
              className="plain-button"
              onClick={() => onResearch(comparisonResearch(saved))}
            >
              带入研究 <ArrowRightOutlined aria-hidden="true" />
            </button>
            <small>使用这份对比快照作为研究证据。</small>
          </div>
        </section>
      )}
    </div>
  );
}

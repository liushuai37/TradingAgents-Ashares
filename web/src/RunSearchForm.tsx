import { useState, type FormEvent } from "react";
import { InstrumentPicker } from "./InstrumentPicker";
import { materialPath, materialsApi, type Material } from "./frameworks/materials/materials-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import {
  initialSearch,
  runSearchHref,
  searchProblem,
  signalKinds,
  tradeOutcomes,
  type HistoryField,
  type SearchLocation,
} from "./research-history";

export function RunSearchForm({ route, refresh }: { route: SearchLocation; refresh: () => void }) {
  const [draft, setDraft] = useState(route.filters);
  const [limit, setLimit] = useState(route.limit);
  const [message, setMessage] = useState("");
  const [options, setOptions] = useState(Boolean(draft.materialId || draft.materialVersion));
  const materials = useMonitorSnapshot<{ materials: Material[] }>(options ? materialsApi : null, false);
  const hasMaterial = materials.data?.materials.some((row) => row.id === draft.materialId);
  const versions = useMonitorSnapshot<{ versions: { version: string; updatedAt: string }[] }>(
    hasMaterial && draft.materialId ? materialPath(draft.materialId) + "/versions?limit=50" : null,
    false,
  );
  function edit(field: HistoryField, value: string) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setMessage("");
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const issue = searchProblem(draft);
    if (issue) {
      setMessage(issue);
      return;
    }
    const next = runSearchHref({ filters: draft, limit, picks: route.picks });
    if (next === window.location.hash) refresh();
    else window.location.hash = next;
  }
  function input(
    field: HistoryField,
    label: string,
    options: { type?: string; placeholder?: string; list?: string; step?: string; maxLength?: number } = {},
  ) {
    return (
      <label className="run-search-field">
        {label}
        <input
          name={field}
          {...options}
          value={draft[field] ?? ""}
          onChange={(e) => edit(field, e.target.value)}
        />
      </label>
    );
  }
  function choice(field: HistoryField, label: string, options: Record<string, string>) {
    return (
      <label className="run-search-field">
        {label}
        <select
          aria-label={label}
          name={field}
          value={draft[field] ?? ""}
          onChange={(e) => edit(field, e.target.value)}
        >
          <option value="">全部</option>
          {Object.entries(options).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const initialAdvanced = Object.keys(route.filters).some(
    (key) => !["symbol", "from", "to", "sessionId"].includes(key),
  );
  return (
    <form className="paper run-search-form" onSubmit={submit}>
      <h2>检索历史轮次</h2>
      <div className="run-search-fields">
        {draft.symbol === "A股市场" ? (
          <label className="run-search-field">
            研究对象
            <select value={draft.symbol} onChange={(event) => edit("symbol", event.target.value)}>
              <option value="">选择股票</option>
              <option value="A股市场">A股市场</option>
            </select>
          </label>
        ) : (
          <InstrumentPicker
            id="run-search-symbol"
            kind="stock"
            label="股票"
            value={draft.symbol ?? ""}
            onChange={(symbol) => edit("symbol", symbol)}
          />
        )}
        {input("sessionId", "会话编号", { placeholder: "完整会话编号" })}
        {input("from", "研究开始日期", { type: "date" })}
        {input("to", "研究结束日期", { type: "date" })}
      </div>
      <details
        open={initialAdvanced || undefined}
        onToggle={(e) => {
          if (e.currentTarget.open) setOptions(true);
        }}
      >
        <summary>框架、信号与复盘条件</summary>
        <div className="run-search-fields">
          {input("frameworkId", "框架或方法", {
            list: "run-search-frameworks",
            placeholder: "选择或输入编号",
          })}
          <datalist id="run-search-frameworks">
            <option value="chanlun">缠论结构</option>
            <option value="chan-theory">缠论专项方法</option>
            <option value="price-evidence">日线行情证据复核</option>
            <option value="turtle">海龟交易</option>
            <option value="dragon-tiger">龙虎榜披露</option>
            <option value="sector-rotation">板块轮动</option>
          </datalist>
          {input("ruleVersion", "算法 / 规则版本", { placeholder: "完整版本号" })}
          {choice("signalKind", "框架信号类型", signalKinds)}
          {input("materialId", "Skill / 资料编号", {
            list: "run-search-materials",
            placeholder: "选择或输入编号",
          })}
          <datalist id="run-search-materials">
            {materials.data?.materials.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </datalist>
          {input("materialVersion", "Skill / 资料版本", {
            list: "run-search-versions",
            placeholder: "完整 SHA-256",
            maxLength: 64,
          })}
          <datalist id="run-search-versions">
            {versions.data?.versions.map((v, index) => (
              <option key={v.version + index} value={v.version}>
                {v.updatedAt}
              </option>
            ))}
          </datalist>
          {choice("outcome", "交易结果", tradeOutcomes)}
          {input("minReturnPct", "最低实际收益率（%）", { type: "number", step: "any" })}
          {input("maxReturnPct", "最高实际收益率（%）", { type: "number", step: "any" })}
          {choice("mode", "数据来源", { offline: "离线合成样本", tushare: "Tushare Pro" })}
          {input("runId", "轮次编号", { placeholder: "完整轮次编号" })}
          {input("knownAt", "知识截止时刻（含时区）", { placeholder: "2026-12-02T15:00:00+08:00" })}
        </div>
      </details>
      {message && (
        <p className="error-note" role="alert">
          {message}
        </p>
      )}
      <div className="run-search-actions">
        <button type="submit" className="primary">
          检索轮次
        </button>
        <a
          className="plain-button"
          href={runSearchHref({ picks: route.picks })}
          onClick={() => {
            setDraft({});
            setLimit(initialSearch.limit);
            setMessage("");
          }}
        >
          清空筛选
        </a>
        <label>
          每页{" "}
          <select aria-label="每页轮数" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {[...new Set([10, 20, 50, route.limit])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  {n} 轮
                </option>
              ))}
          </select>
        </label>
      </div>
    </form>
  );
}

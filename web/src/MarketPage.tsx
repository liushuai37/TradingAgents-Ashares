import { ArrowRightOutlined, BarChartOutlined } from "@ant-design/icons";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { addDays, isCalendarDate } from "../../src/contracts/dates";
import type { MarketKind, MarketQuery, MarketStudy } from "../../src/data/ashares/market";
import { shanghaiToday } from "./dataset-query";
import { MarketResult } from "./MarketResult";
import { RotationWatch } from "./RotationWatch";
import { type ResearchInput, request } from "./task-data";
import "./dataset-explorer.css";
import "./comparison.css";

type Saved = { snapshotId: string; market: MarketStudy };
const titles = { breadth: "市场广度", rotation: "行业轮动" };

function initialQuery(mode: MarketQuery["mode"], today: string, params?: URLSearchParams): MarketQuery {
  const offline = mode === "offline";
  const max = offline ? "2026-11-20" : today;
  const bounded = (v: string | null | undefined) =>
    v && isCalendarDate(v) && v <= max && (!offline || v >= "2026-11-16") ? v : undefined;
  const asOf = bounded(params?.get("asOf")) ?? max;
  const from = bounded(params?.get("from"));
  return { mode, from: from && from <= asOf ? from : offline ? "2026-11-16" : addDays(asOf, -6), asOf };
}

export function MarketPage({
  kind,
  hash,
  onResearch,
}: {
  kind: MarketKind;
  hash: string;
  onResearch: (input: ResearchInput) => void;
}) {
  const today = shanghaiToday();
  const [form, setForm] = useState(() => {
    const params = new URLSearchParams(hash.slice(1));
    return initialQuery(params.get("mode") === "tushare" ? "tushare" : "offline", today, params);
  });
  const [saved, setSaved] = useState<Saved>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const current = useRef<AbortController>(null);
  useEffect(() => () => current.current?.abort(), []);
  const title = titles[kind];
  const offline = form.mode === "offline";
  function changeMode(mode: MarketQuery["mode"]) {
    current.current?.abort();
    setPending(false);
    setSaved(undefined);
    setError("");
    setForm(initialQuery(mode, today));
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setPending(true);
    setSaved(undefined);
    setError("");
    try {
      const value = await request<Saved>(`/api/data/ashares/market/${kind}?${new URLSearchParams(form)}`, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!controller.signal.aborted) setSaved(value);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "市场查询失败");
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }
  function attach({ market, snapshotId }: Saved) {
    const { mode, from, asOf } = market.data.query;
    const question =
      kind === "breadth"
        ? "上涨和下跌家数如何变化？成交额与市场参与度是否一致？"
        : "哪些行业领先？领先行业持续了多久，排名和成交额占比发生了什么变化？";
    onResearch({
      mode,
      date: asOf,
      symbol: "A股市场",
      marketId: snapshotId,
      question: `请根据 ${from} 至 ${asOf} 的${title}快照分析。${question} 请引用数据并说明覆盖范围。`,
    });
  }
  const maxDays = kind === "breadth" ? 31 : 366;
  const endLimit = isCalendarDate(form.from) ? addDays(form.from, maxDays - 1) : today;
  const max = [endLimit, offline ? "2026-11-20" : today].sort()[0];
  return (
    <div className="comparison-page">
      <header className="page-title">
        <span className="tile-icon">
          <BarChartOutlined aria-hidden="true" />
        </span>
        <h1>{title}</h1>
      </header>
      {kind === "rotation" && <RotationWatch />}
      <section className="paper comparison-query">
        {kind === "rotation" && <h2 className="watch-query-heading">历史轮动查询</h2>}
        <form className="comparison-form market-form" onSubmit={submit}>
          <div className="comparison-fields">
            <div className="dataset-field">
              <label htmlFor="market-mode">数据来源</label>
              <select
                id="market-mode"
                value={form.mode}
                onChange={(e) => changeMode(e.target.value as MarketQuery["mode"])}
              >
                <option value="offline">离线合成样本</option>
                <option value="tushare">Tushare Pro</option>
              </select>
            </div>
            <div className="dataset-field">
              <label htmlFor="market-from">起始日期</label>
              <input
                id="market-from"
                type="date"
                required
                min={offline ? "2026-11-16" : kind === "rotation" ? "2021-12-13" : undefined}
                max={form.asOf || today}
                value={form.from}
                onChange={(e) => setForm({ ...form, from: e.target.value })}
              />
            </div>
            <div className="dataset-field">
              <label htmlFor="market-end">截止日期</label>
              <input
                id="market-end"
                type="date"
                required
                min={form.from}
                max={max}
                value={form.asOf}
                onChange={(e) => setForm({ ...form, asOf: e.target.value })}
              />
            </div>
          </div>
          <div className="dataset-actions">
            <button type="submit" className="primary" disabled={pending}>
              {pending ? "查询中…" : `查询${title}`}
            </button>
            <small>
              {offline
                ? "合成样本覆盖 2026-11-16 至 2026-11-20。"
                : kind === "rotation"
                  ? "申万 2021 版一级行业，自 2021-12-13 起可查，单次最多 366 个自然日。"
                  : "单次最多 31 个自然日。"}
            </small>
          </div>
          {pending && <p role="status">正在读取交易日历和历史行情…</p>}
          {error && (
            <p role="alert" className="error-note">
              {error}
            </p>
          )}
        </form>
      </section>
      {saved && (
        <section className="paper comparison-output">
          <MarketResult market={saved.market} />
          <div className="dataset-research-action">
            <button type="button" className="plain-button" onClick={() => attach(saved)}>
              带入研究 <ArrowRightOutlined aria-hidden="true" />
            </button>
            <small>研究引用本次查询保存的快照。</small>
          </div>
        </section>
      )}
    </div>
  );
}

import { type FormEvent, lazy, Suspense, useRef, useState } from "react";
import { shanghaiToday } from "./dataset-query";
import { cycleHref } from "./cycle/cycle-data";
import { InstrumentPicker } from "./InstrumentPicker";
import { MethodTable } from "./MethodReadout";
import { PositionMonitors } from "./PositionMonitors";
import type { RiskCutoff } from "./risk-data";
import { StrategyRiskLinks } from "./StrategyRiskLinks";
import {
  type Portfolio,
  reviewLink,
  shown,
  type Trade,
  taskLabel,
  useResearchChoices,
  useSnapshot,
} from "./review-data";
import { type ResearchSession, sessionHref, sessionsApi } from "./session-data";
import { TradeChart } from "./TradeChart";
import { TradeCorrections } from "./TradeCorrections";
import { DistributionEntry, DistributionHistory } from "./PortfolioDistributions";
import { api, modeText, request, type Task, taskHref } from "./task-data";
import "./review-desk.css";

const path = "/api/research/portfolio";
const PositionRisk = lazy(() => import("./PositionRisk"));
const cashKinds = { opening: "期初资金", deposit: "转入资金", withdrawal: "转出资金" } as const;
export function PortfolioResult({ snapshot: p, riskCutoff, openTrade }: {
  snapshot: Portfolio;
  riskCutoff?: RiskCutoff | "live";
  openTrade?: (id: string) => void;
}) {
  const t = p.totals;
  return (
    <section className="paper review-section">
      <h2>组合估值</h2>
      <p className="muted">
        {p.asOf} · {modeText(p.mode === "offline" ? "offline" : "tushare")} · 人民币
      </p>
      <dl className="review-metrics">
        {Object.entries({
          ...(p.account ? { 账户现金: p.account.cash, 账户总资产: p.account.totalAssets } : {}),
          持仓市值: t.value,
          持仓成本: t.cost,
          已实现盈亏: t.realized,
          浮动盈亏: t.unrealized,
          合计盈亏: t.pnl,
          累计费用: t.fees,
          ...(t.dividendCash != null ? { 到账净分红: t.dividendCash, 成交及分红净现金流: t.netCashFlow } : { 成交净现金流: t.netCashFlow }),
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v == null ? "无法估值" : shown(v, " 元")}</dd>
          </div>
        ))}
      </dl>
      {p.account && !p.account.openingKnown && <p>该日尚无期初资金记录，账户现金与总资产待核对。</p>}
      {!!p.account?.cashFlows.length && (
        <MethodTable
          caption="账户资金流水"
          headings={["日期", "类型", "金额（元）", "说明"]}
          rows={p.account.cashFlows.map((f) => [f.date, cashKinds[f.kind], f.amount, f.note])}
        />
      )}
      {!p.positions.length && <p>截至该日没有持仓。</p>}
      {p.positions.some((h) => h.weightPct != null && h.quantity > 0) && (
        <figure className="weight-chart">
          <figcaption>持仓市值占比</figcaption>
          {p.positions
            .filter((h) => h.weightPct != null && h.quantity > 0)
            .map((h) => (
              <label key={h.symbol}>
                <span>{h.symbol}</span>
                <meter min="0" max="100" value={h.weightPct!} />
                <span>{shown(h.weightPct, "%")}</span>
              </label>
            ))}
        </figure>
      )}
      <MethodTable
        caption="按证券汇总的持仓"
        headings={[
          "证券",
          "股数",
          "平均成本",
          "市值（元）",
          "组合权重",
          "已实现 / 浮动盈亏（元）",
          "估值依据",
        ]}
        rows={p.positions.map((h) => [
          h.symbol,
          h.quantity,
          shown(h.averageCost),
          shown(h.value),
          shown(h.weightPct, "%"),
          shown(h.realized) + " / " + shown(h.unrealized),
          h.mark ? (
            <a key="mark" href={reviewLink("replay", { task: h.mark.taskId, asOf: h.mark.date })}>
              {h.mark.date} · {shown(h.mark.price)} 元 · {h.mark.source} {h.mark.evidence} · 距估值日{" "}
              {h.mark.staleDays} 天
            </a>
          ) : (
            "无可用收盘价"
          ),
        ])}
      />
      <TradeChart portfolio={p} />
      {p.distributions && <DistributionHistory events={p.distributions} boundary={{ asOf:p.asOf,knownAt:p.knownAt }}/>}
      {p.strategyPositions && p.strategyPositions.length > 0 && (
        <MethodTable
          caption="按策略核算的仓位与成本"
          headings={[
            "策略",
            "证券",
            "持仓 / 可卖（股）",
            "剩余成本（元）",
            "平均成本",
            ...(t.dividendCash != null ? ["到账净分红（元）"] : []),
            "已实现 / 浮动盈亏（元）",
            "策略风控",
          ]}
          rows={p.strategyPositions.map((h) => [
            h.strategy,
            h.symbol,
            `${h.quantity} / ${h.sellableQuantity}`,
            shown(h.cost),
            shown(h.averageCost),
            ...(t.dividendCash != null ? [shown(h.dividendCash)] : []),
            shown(h.realized) + " / " + shown(h.unrealized),
            riskCutoff ? <StrategyRiskLinks key="risk" scope={{
              mode:p.mode==="offline"?"offline":"tushare",symbol:h.symbol,strategy:h.strategy,
              ...(riskCutoff==="live"?{}:{cutoff:riskCutoff}),
            }} back={reviewLink("portfolio",{mode:p.mode,asOf:p.asOf,...(riskCutoff==="live"?{}:{knownAt:riskCutoff.knownAt})})} /> : "该估值版本未留存风控截止时刻",
          ])}
        />
      )}
      <MethodTable
        caption="人工成交与当时判断"
        headings={[
          "成交日",
          "策略",
          "时间",
          "证券",
          "方向",
          "股数",
          "成交价",
          "费用（元）",
          "当时判断",
          "研究来源",
          "研究生成时点",
          "会话复盘",
          "成交修订",
        ]}
        rows={p.trades.map((x) => [
          x.date,
          x.strategy ?? "未分配",
          x.time,
          x.symbol,
          x.side === "buy" ? "买入" : "卖出",
          x.quantity,
          x.price.toLocaleString("zh-CN", { maximumFractionDigits: 4 }),
          shown(x.fees),
          x.judgment,
          x.taskId ? (
            <a key="report" href={taskHref(x.taskId, "report")}>
              {x.researchDate} · {x.evidence}
            </a>
          ) : x.sessionId ? (
            <a key="session" href={sessionHref({ session: x.sessionId })}>
              成交归属会话
            </a>
          ) : (
            "未关联研究"
          ),
          {
            unlinked: "独立录入",
            prior: "成交前已有报告",
            retrospective: "事后绑定研究",
            unknown: "生成时间未知",
          }[x.researchTiming] ?? "生成时间未知",
          x.sessionId ? <a key="cycle" href={cycleHref(x.sessionId)}>打开会话复盘</a> : "归属未记录",
          openTrade ? (
            <button type="button" onClick={() => openTrade(x.id)}>
              查看 / 更正{x.revision ? " · v" + x.revision : ""}
            </button>
          ) : [x.revision ? "版本 " + x.revision : "版本未记录", x.correctedAt, x.correctionReason].filter(Boolean).join(" · "),
        ])}
      />
      <MethodTable
        caption="已作废的成交"
        headings={["成交编号", "证券 / 策略", "作废前成交日期", "作废版本", "作废时间", "作废原因", "修订记录"]}
        rows={(p.voidedTrades ?? []).map(x => [
          x.id, x.symbol + " / " + (x.strategy ?? "未分配"), x.date, x.revision, x.correctedAt, x.correctionReason,
          openTrade ? <button type="button" onClick={() => openTrade(x.id)}>查看作废记录</button> : "已作废",
        ])}
      />
      {p.notes.map((n) => (
        <p key={n} className="muted">
          {n}
        </p>
      ))}
      {p.snapshotId && <a href={reviewLink("portfolio", { snapshot: p.snapshotId })}>打开此估值版本</a>}
    </section>
  );
}

type BarsEvidence = {
  series: { evidence: string; symbol: string; source: string; asOf: string | null }[];
  extensions?: { evidence: string; subject?: string; summary: string }[];
  tables?: { evidence: string }[];
  comparisons?: { evidence: string }[];
  markets?: { evidence: string }[];
};
function RecordTrade({
  task,
  mode,
  initialEvidence,
  strategies,
  onSaved,
}: {
  task?: Task;
  mode: "offline" | "tushare";
  initialEvidence: string;
  strategies: string[];
  onSaved: (date: string) => void;
}) {
  const { data, error: loadError } = useSnapshot<BarsEvidence>(task ? api + "/" + task.id + "/evidence" : "");
  const [symbol, setSymbol] = useState("");
  const chosenSymbol = task?.input.symbol ?? symbol;
  const sessions = useSnapshot<{ sessions: ResearchSession[] }>(
    !task && /^\d{6}\.(?:SH|SZ|BJ)$/.test(chosenSymbol)
      ? sessionsApi + "?" + new URLSearchParams({ symbol: chosenSymbol, limit: "200" })
      : "",
  );
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const prior = useRef<{ body: string; key: string } | null>(null);
  const rows = data
    ? [
        ...data.series,
        ...(data.extensions ?? []),
        ...(data.comparisons ?? []),
        ...(data.tables ?? []),
        ...(data.markets ?? []),
      ]
    : [];
  const refs = [...new Set(rows.map((row) => row.evidence))];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget,
      f = new FormData(form);
    const body = JSON.stringify({
      ...(task ? { taskId: task.id, evidence: f.get("evidence") } : {}),
      ...(!task && f.get("session") ? { sessionId: f.get("session") } : {}),
      mode,
      symbol: task?.input.symbol ?? symbol,
      strategy: String(f.get("strategy") ?? "").trim(),
      date: f.get("date"),
      time: f.get("time"),
      side: f.get("side"),
      quantity: Number(f.get("quantity")),
      price: Number(f.get("price")),
      fees: Number(f.get("fees")),
      judgment: f.get("judgment"),
    });
    const key = prior.current?.body === body ? prior.current.key : crypto.randomUUID();
    prior.current = { body, key };
    setBusy(true);
    setError("");
    try {
      const t = await request<Trade>(path + "/trades", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
      });
      prior.current = null;
      form.reset();
      onSaved(t.date);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="review-form" onSubmit={submit}>
      {task ? (
        <>
          <label>
            证券
            <input value={task.input.symbol} readOnly />
          </label>
          <label>
            依据证据
            <input
              name="evidence"
              required
              list="trade-evidence-list"
              pattern="e[1-9][0-9]*"
              placeholder="如 e1"
              key={refs.join()}
              defaultValue={initialEvidence || refs[0] || ""}
            />
            <datalist id="trade-evidence-list">
              {refs.map((id) => (
                <option value={id} key={id}>
                  {data?.extensions?.find((r) => r.evidence === id)?.summary ||
                    data?.series.find((r) => r.evidence === id)?.source ||
                    "研究快照"}
                </option>
              ))}
            </datalist>
          </label>
        </>
      ) : mode === "tushare" ? (
        <InstrumentPicker
          id="trade-symbol"
          label="成交证券"
          kind="stock"
          required
          value={symbol}
          onChange={setSymbol}
        />
      ) : (
        <label>
          成交证券
          <input
            required
            placeholder="如 600519.SH"
            pattern="[0-9]{6}\.(SH|SZ|BJ)"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
          />
        </label>
      )}
      <label>
        成交归属策略
        <input
          name="strategy"
          list="trade-strategies"
          required
          maxLength={80}
          placeholder="选择已有策略或输入策略名称"
        />
        <datalist id="trade-strategies">
          {strategies.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </label>
      <label>
        成交日期
        <input type="date" name="date" required max={shanghaiToday()} />
      </label>
      {!task && (
        <label>
          归属研究会话
          <select key={chosenSymbol} name="session" defaultValue="">
            <option value="">按策略持仓匹配，首次买入建立补录会话</option>
            {sessions.data?.sessions
              .filter((s) => s.mode === mode && !s.archivedAt)
              .map((s) => (
                <option value={s.id} key={s.id}>
                  {s.source === "TRADE_IMPORT" ? "成交补录" : "研究"} ·{" "}
                  {s.createdAt?.slice(0, 10) ?? "日期未知"} · {s.id}
                </option>
              ))}
          </select>
        </label>
      )}
      <label>
        成交时间（上海）
        <input type="time" name="time" required />
      </label>
      <label>
        方向
        <select name="side">
          <option value="buy">买入</option>
          <option value="sell">卖出</option>
        </select>
      </label>
      <label>
        成交数量（股）
        <input type="number" name="quantity" required min="1" step="1" />
      </label>
      <label>
        成交价（元）
        <input type="number" name="price" required min="0.0001" step="0.0001" />
      </label>
      <label>
        实际费用（元）
        <input type="number" name="fees" required min="0" step="0.01" />
      </label>
      <label className="review-wide">
        当时的判断与依据（选填）
        <textarea name="judgment" rows={3} maxLength={2000} />
      </label>
      <p className="muted review-wide">
        {task
          ? `依据研究截至 ${task.input.date}，成交应发生在其后的交易日。`
          : "直接录入的成交按所选策略入账，可在归属会话查看交割记录。"}
        按交割记录填写实际价格和费用。
      </p>
      {loadError || error ? <p role="alert">{loadError || error}</p> : null}
      <button className="primary" type="submit" disabled={busy}>
        {busy ? "正在记录…" : "保存人工成交"}
      </button>
    </form>
  );
}
function CashEntry({ mode, onSaved }: { mode: "offline" | "tushare"; onSaved: (day: string) => void }) {
  const last = useRef<{ body: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const day = String(fields.get("date"));
    const body = JSON.stringify({
      mode,
      date: day,
      kind: fields.get("kind"),
      amount: fields.get("amount"),
      note: fields.get("note"),
    });
    const key = last.current?.body === body ? last.current.key : crypto.randomUUID();
    last.current = { body, key };
    setBusy(true);
    setFeedback("");
    try {
      await request(path + "/cash-flows", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
      });
      last.current = null;
      form.reset();
      onSaved(day);
      setFeedback(`${day} 的资金流水已保存。`);
    } catch (error) {
      setFeedback((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="paper review-section">
      <h2>记录账户资金</h2>
      <form onSubmit={submit} className="review-form">
        <label>
          流水类型
          <select name="kind">
            {Object.entries(cashKinds).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          资金日期
          <input required type="date" name="date" max={shanghaiToday()} />
        </label>
        <label>
          金额（元）
          <input required type="number" name="amount" min="0" step="0.01" />
        </label>
        <label>
          流水说明
          <input required name="note" maxLength={500} />
        </label>
        <button className="primary" type="submit" disabled={busy}>
          {busy ? "正在保存…" : "保存资金流水"}
        </button>
        {feedback && <p role="status">{feedback}</p>}
      </form>
    </section>
  );
}

function PortfolioDesk({ params }: { params: URLSearchParams }) {
  const { tasks, error: taskError } = useResearchChoices();
  const [mode, setMode] = useState<"tushare" | "offline">(
    params.get("mode") === "tushare" ? "tushare" : "offline",
  );
  const [day, setDay] = useState(params.get("asOf") || shanghaiToday()),
    [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState(params.get("task") ?? ""),
    [saved, setSaved] = useState("");
  const [tradeId, setTradeId] = useState(params.get("trade") ?? "");
  const selectedKnownAt = params.get("knownAt");
  const snapshot = useSnapshot<Portfolio>(
    day ? path + "?" + new URLSearchParams({ mode, asOf: day, ...(selectedKnownAt ? { knownAt: selectedKnownAt } : {}) }) : "",
    revision,
  );
  const available = tasks.filter((t) => t.input.mode === mode && t.input.symbol !== "A股市场");
  const riskCutoff = selectedKnownAt
    ? {asOf:day,knownAt:selectedKnownAt}
    : day===shanghaiToday() ? "live" : {asOf:day,knownAt:day+"T23:59:59.999999+08:00"};
  const task = available.find((t) => t.id === selected);
  return (
    <>
      <section className="paper review-section">
        <h2>复盘范围</h2>
        <p><a href={sessionHref()}>按研究会话复盘交易或验证未交易决策</a></p>
        <div className="review-form">
          <label>
            记录来源
            <select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value === "offline" ? "offline" : "tushare");
                setSelected("");
                setSaved("");
              }}
            >
              <option value="offline">离线演练</option>
              <option value="tushare">Tushare 研究</option>
            </select>
          </label>
          <label>
            估值日期
            <input type="date" max={shanghaiToday()} value={day} onChange={(e) => setDay(e.target.value)} />
          </label>
        </div>
      </section>
      {snapshot.data ? (
        selectedKnownAt && Date.parse(snapshot.data.knownAt ?? "") !== Date.parse(selectedKnownAt) ? (
          <p role="alert">返回的组合记录与所选知识时点不符。</p>
        ) : <PortfolioResult snapshot={snapshot.data} riskCutoff={riskCutoff} openTrade={selectedKnownAt ? undefined : setTradeId} />
      ) : (
        <p role="status">{snapshot.error || "正在读取组合…"}</p>
      )}
      {selectedKnownAt ? <p>截至 {selectedKnownAt} 已知的组合记录。 <a href={reviewLink("portfolio",{mode, asOf:shanghaiToday()})}>查看当前组合</a></p> : <>
      {tradeId && <TradeCorrections key={tradeId} tradeId={tradeId} mode={mode} onClose={() => setTradeId("")}
        onSaved={() => setRevision(n => n+1)}/>}
      <PositionMonitors key={"monitor-" + mode} mode={mode} revision={revision} />
      <CashEntry
        key={mode}
        mode={mode}
        onSaved={(date) => {
          setRevision((n) => n + 1);
          if (date > day) setDay(date);
        }}
      />
      <DistributionEntry key={`distribution-${mode}`} mode={mode} onSaved={(date) => {
        setRevision(n=>n+1);
        if (date>day) setDay(date);
      }}/>
      <section className="paper review-section">
        <h2>记录人工成交</h2>
        <label className="review-field">
          研究关联
          <select
            value={task?.id ?? ""}
            onChange={(e) => {
              setSelected(e.target.value);
              setSaved("");
            }}
          >
            <option value="">直接录入实际成交</option>
            {available.map((t) => (
              <option value={t.id} key={t.id}>
                {taskLabel(t)}
              </option>
            ))}
          </select>
        </label>
        {taskError && <p role="alert">{taskError}</p>}
        {saved && <p role="status">{saved} 的成交已保存。</p>}
        {(!selected || task) && (
          <RecordTrade
            key={mode + "/" + selected}
            task={task}
            mode={mode}
            initialEvidence={params.get("evidence") ?? ""}
            strategies={[...new Set((snapshot.data?.strategyPositions ?? []).map((p) => p.strategy))]}
            onSaved={(date) => {
              setSaved(date);
              setRevision((n) => n + 1);
              if (day < date) setDay(date);
            }}
          />
        )}
      </section>
      </>}
    </>
  );
}
export function PortfolioPage({ hash }: { hash: string }) {
  const params = new URLSearchParams(hash.slice(1)),
    id = params.get("snapshot");
  const fixed = useSnapshot<Portfolio>(id ? path + "/snapshots/" + encodeURIComponent(id) : "");
  if (params.get("panel")==="risk") return <Suspense fallback={<p role="status">正在载入持仓风控…</p>}><PositionRisk hash={hash}/></Suspense>;
  return (
    <div className="review-page">
      <header className="page-title">
        <h1>交易复盘与组合</h1>
      </header>
      {id ? (
        <>
          {fixed.data ? (
            <PortfolioResult snapshot={fixed.data} />
          ) : (
            <p role="status">{fixed.error || "正在读取已保存估值…"}</p>
          )}
          <a
            href={reviewLink("portfolio", {
              mode: fixed.data?.mode ?? "offline",
              asOf: fixed.data?.asOf ?? shanghaiToday(),
            })}
          >
            返回组合查询
          </a>
        </>
      ) : (
        <PortfolioDesk key={hash} params={params} />
      )}
    </div>
  );
}

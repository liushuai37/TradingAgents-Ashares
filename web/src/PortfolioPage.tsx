import { type FormEvent, useRef, useState } from "react";
import { shanghaiToday } from "./dataset-query";
import { InstrumentPicker } from "./InstrumentPicker";
import { MethodTable } from "./MethodReadout";
import {
  type Portfolio,
  reviewLink,
  shown,
  type Trade,
  taskLabel,
  useResearchChoices,
  useSnapshot,
} from "./review-data";
import { TradeChart } from "./TradeChart";
import { api, modeText, request, type Task, taskHref } from "./task-data";
import "./review-desk.css";

const path = "/api/research/portfolio";
export function PortfolioResult({ snapshot: p }: { snapshot: Portfolio }) {
  const t = p.totals;
  return (
    <section className="paper review-section">
      <h2>组合估值</h2>
      <p className="muted">
        {p.asOf} · {modeText(p.mode === "offline" ? "offline" : "tushare")} · 人民币
      </p>
      <dl className="review-metrics">
        {Object.entries({
          持仓市值: t.value,
          持仓成本: t.cost,
          已实现盈亏: t.realized,
          浮动盈亏: t.unrealized,
          合计盈亏: t.pnl,
          累计费用: t.fees,
          成交净现金流: t.netCashFlow,
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v == null ? "无法估值" : shown(v, " 元")}</dd>
          </div>
        ))}
      </dl>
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
      <MethodTable
        caption="人工成交与当时判断"
        headings={[
          "成交日",
          "时间",
          "证券",
          "方向",
          "股数",
          "成交价",
          "费用（元）",
          "当时判断",
          "研究来源",
          "研究生成时点",
        ]}
        rows={p.trades.map((x) => [
          x.date,
          x.time,
          x.symbol,
          x.side === "buy" ? "买入" : "卖出",
          x.quantity,
          shown(x.price),
          shown(x.fees),
          x.judgment,
          x.taskId ? (
            <a key="report" href={taskHref(x.taskId, "report")}>
              {x.researchDate} · {x.evidence}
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
        ])}
      />
      {p.notes.map((n) => (
        <p key={n} className="muted">
          {n}
        </p>
      ))}
      <a href={reviewLink("portfolio", { snapshot: p.snapshotId })}>打开此估值版本</a>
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
  onSaved,
}: {
  task?: Task;
  mode: "offline" | "tushare";
  initialEvidence: string;
  onSaved: (date: string) => void;
}) {
  const { data, error: loadError } = useSnapshot<BarsEvidence>(task ? api + "/" + task.id + "/evidence" : "");
  const [symbol, setSymbol] = useState("");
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
      mode,
      symbol: task?.input.symbol ?? symbol,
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
        成交日期
        <input type="date" name="date" required max={shanghaiToday()} />
      </label>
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
        当时的判断与依据
        <textarea name="judgment" required rows={3} maxLength={2000} />
      </label>
      <p className="muted review-wide">
        {task
          ? `依据研究截至 ${task.input.date}，成交应发生在其后的交易日。`
          : "独立录入的成交仅保留交割记录及手工判断。"}
        按交割记录填写实际价格和费用。
      </p>
      {loadError || error ? <p role="alert">{loadError || error}</p> : null}
      <button className="primary" type="submit" disabled={busy}>
        {busy ? "正在记录…" : "保存人工成交"}
      </button>
    </form>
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
  const snapshot = useSnapshot<Portfolio>(
    day ? path + "?" + new URLSearchParams({ mode, asOf: day }) : "",
    revision,
  );
  const available = tasks.filter((t) => t.input.mode === mode && t.input.symbol !== "A股市场");
  const task = available.find((t) => t.id === selected);
  return (
    <>
      <section className="paper review-section">
        <h2>复盘范围</h2>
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
        <PortfolioResult snapshot={snapshot.data} />
      ) : (
        <p role="status">{snapshot.error || "正在读取组合…"}</p>
      )}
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
            <option value="">独立录入（未关联研究）</option>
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
            onSaved={(date) => {
              setSaved(date);
              setRevision((n) => n + 1);
              if (day < date) setDay(date);
            }}
          />
        )}
      </section>
    </>
  );
}
export function PortfolioPage({ hash }: { hash: string }) {
  const params = new URLSearchParams(hash.slice(1)),
    id = params.get("snapshot");
  const fixed = useSnapshot<Portfolio>(id ? path + "/snapshots/" + encodeURIComponent(id) : "");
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

import { useEffect, useRef, useState, type FormEvent } from "react";
import { shanghaiToday } from "./dataset-query";
import { DynamicExit } from "./DynamicExit";
import { PortfolioDisclosures } from "./PortfolioDisclosures";
import { PortfolioAnnouncements } from "./PortfolioAnnouncements";
import type { Portfolio } from "./review-data";
import { sessionHref } from "./session-data";
import { HttpError, request, taskHref } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import {
  accountName,
  allowedBack,
  parseRisk,
  priceText,
  riskChange,
  riskHref,
  inRiskScope,
  riskMoment as moment,
  riskPath,
  riskStateLabels,
  type RiskCutoff,
  type RiskData,
  type RiskDraft,
  type RiskLog,
  type RiskQuote,
  type RiskScope,
  type RiskSection,
} from "./risk-data";
import "./position-risk.css";

function Revision({ value }: { value: string | null }) {
  return value ? <code title={value}>{value.slice(0, 12)}</code> : <>无版本</>;
}
function quoteFacts(quote: RiskQuote) {
  return (
    <>
      {priceText(quote.price)} ·{" "}
      {({ minute: "分钟收盘", daily: "日收盘", "saved-daily": "留存日收盘" } as Record<string, string>)[
        quote.kind
      ] ?? quote.kind}{" "}
      · {quote.quotedAt ? moment(quote.quotedAt) : quote.date} · {quote.source || "来源未记录"}
      {quote.releaseId != null && <> · 行情发布号 {quote.releaseId}</>}
      {quote.sourceEndpoint && <> · 来源接口 {quote.sourceEndpoint}</>}
      {quote.taskId && quote.evidence && (
        <>
          {" "}
          · <a href={taskHref(quote.taskId, "studio")}>原始研究报价 {quote.evidence}</a>
        </>
      )}
      {quote.dataVersion && (
        <>
          {" "}
          · 行情版本 <code>{quote.dataVersion}</code>
        </>
      )}
    </>
  );
}
export function RiskReading({ data }: { data: RiskData }) {
  const e = data.lastEvaluation,
    r = data.rule;
  return (
    <section className="paper risk-panel">
      <header>
        <h2>
          {data.symbol} · {data.strategy}
        </h2>
        <span>
          {accountName(data.mode)} ·{" "}
          {data.positionVerified === false ? "持仓数量待核实" : data.quantity + " 股"}
        </span>
      </header>
      <dl className="risk-facts">
        <div>
          <dt>固定止损价</dt>
          <dd>{priceText(r?.stopLoss)}</dd>
        </div>
        <div>
          <dt>固定止盈价</dt>
          <dd>{priceText(r?.takeProfit)}</dd>
        </div>
        <div>
          <dt>规则状态</dt>
          <dd>
            {data.positionVerified === false ? "持仓资料待核实" : (riskStateLabels[data.state] ?? data.state)}
          </dd>
        </div>
      </dl>
      <p>
        按未复权人民币价格评估。
        {r && (
          <>
            本版生效于 {moment(r.recordedAt)} · 版本 <Revision value={r.revision} /> · {r.reason}
          </>
        )}
      </p>
      {data.stateReason && <p>{data.stateReason}</p>}
      {e ? (
        <>
          <p>
            最近一次核对 {moment(e.checkedAt)} · {riskStateLabels[e.state] ?? e.state}
            {e.reason && " · " + e.reason}
          </p>
          {e.quote ? <p>评估报价　{quoteFacts(e.quote)}</p> : <p>本次没有有效报价。</p>}
        </>
      ) : (
        <p>尚无有效行情评估记录。</p>
      )}
      {data.sessionId && <a href={sessionHref({ session: data.sessionId })}>查看本次持仓会话</a>}
    </section>
  );
}
export function RiskHistoryRows({ rows }: { rows: RiskLog[] }) {
  return (
    <ol className="risk-log">
      {rows.map((item) => (
        <li key={item.type + item.id}>
          <strong>
            {item.type === "rule"
              ? item.stopLoss == null && item.takeProfit == null
                ? "清除阈值"
                : "规则修订"
              : item.kind === "stop_loss"
                ? "止损报警"
                : "止盈报警"}
          </strong>{" "}
          <time dateTime={item.recordedAt}>{moment(item.recordedAt)}</time>
          {item.type === "rule" ? (
            <p>
              止损 {priceText(item.stopLoss)} · 止盈 {priceText(item.takeProfit)} · {item.reason}
            </p>
          ) : (
            <>
              <p>
                触发阈值 {priceText(item.threshold)} · 策略持仓 {item.quantity} 股
              </p>
              {item.quote && <p>触发报价　{quoteFacts(item.quote)}</p>}
            </>
          )}
          <small>
            规则版本 <Revision value={item.revision} />
            {item.sessionId && (
              <>
                {" "}
                · <a href={sessionHref({ session: item.sessionId })}>所属会话</a>
              </>
            )}
          </small>
          <details>
            <summary>查看标识</summary>
            <p>
              记录 <code>{item.id}</code> · 规则版本 <code>{item.revision}</code> · 持仓周期{" "}
              <code>{item.cycleId}</code>
            </p>
          </details>
        </li>
      ))}
    </ol>
  );
}
function RiskHistory({ scope, data }: { scope: RiskScope; data: RiskData }) {
  const [page, setPage] = useState<{ offset: number; cutoff: RiskCutoff }>();
  const older = useMonitorSnapshot<RiskData>(
    page ? riskPath({ ...scope, cutoff: page.cutoff }, page.offset) : null,
    false,
  );
  const result = page ? older.data : data;
  const cutoff = page?.cutoff ?? scope.cutoff ?? { asOf: data.asOf, knownAt: data.knownAt };
  const offset = page?.offset ?? 0;
  return (
    <section className="paper risk-panel">
      <h2>规则变更与报警</h2>
      {page && <p>记录截止 {moment(cutoff.knownAt)}</p>}
      {older.error && (
        <p role="alert">
          {older.error}{" "}
          <button type="button" onClick={older.refresh}>
            重新读取
          </button>
        </p>
      )}
      {!result && !older.error && <p role="status">正在读取记录…</p>}
      {result &&
        (result.history.length ? (
          <RiskHistoryRows rows={result.history} />
        ) : (
          <p>截至此时没有规则变更或报警。</p>
        ))}
      {(offset > 0 || result?.nextOffset != null) && (
        <nav className="risk-actions" aria-label="风控记录分页">
          {offset > 0 && (
            <button type="button" onClick={() => setPage({ offset: Math.max(0, offset - 20), cutoff })}>
              上一页
            </button>
          )}
          <span>第 {Math.floor(offset / 20) + 1} 页</span>
          {result?.nextOffset != null && (
            <button type="button" onClick={() => setPage({ offset: result.nextOffset!, cutoff })}>
              下一页
            </button>
          )}
          {page && !scope.cutoff && (
            <button type="button" onClick={() => setPage(undefined)}>
              查看最新记录
            </button>
          )}
        </nav>
      )}
    </section>
  );
}
export function RiskEditor({
  data,
  scope,
  refresh,
}: {
  data: RiskData;
  scope: RiskScope;
  refresh: () => void;
}) {
  const [draft, setDraft] = useState<RiskDraft>(),
    [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [blocked, setBlocked] = useState(false);
  const active = useRef<AbortController | null>(null),
    intent = useRef<{ body: string; key: string } | undefined>(undefined);
  const openingCycle = useRef<string | null>(null);
  const originalPrices = useRef({ stopLoss: "", takeProfit: "" });
  useEffect(() => () => active.current?.abort(), []);
  const allowed = Boolean(
    !scope.cutoff && data.positionVerified === true && data.quantity > 0 && data.revision,
  );
  const conflict = Boolean(draft && draft.expectedRevision !== data.revision);
  if (scope.cutoff || (!allowed && !draft)) return null;
  function start() {
    if (!data.revision) return;
    openingCycle.current = data.cycleId;
    originalPrices.current = { stopLoss: data.rule?.stopLoss ?? "", takeProfit: data.rule?.takeProfit ?? "" };
    setDraft({
      stopLoss: data.rule?.stopLoss ?? "",
      takeProfit: data.rule?.takeProfit ?? "",
      reason: "",
      expectedRevision: data.revision,
    });
    setBlocked(false);
    setMessage("");
    setError("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || !allowed || blocked || conflict || active.current) return;
    let body: string;
    try {
      body = JSON.stringify(riskChange(draft));
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const token = intent.current?.body === body ? intent.current.key : crypto.randomUUID();
    intent.current = { body, key: token };
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      await request(riskPath(scope), {
        method: "PUT",
        body,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": token,
          "X-Research-Decision": "user",
        },
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setDraft(undefined);
        setMessage("规则修订已保存。");
        setBlocked(false);
        intent.current = undefined;
        refresh();
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : "保存失败。");
        if (e instanceof HttpError && e.status === 409) {
          setBlocked(true);
          refresh();
        }
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      active.current = null;
    }
  }
  return (
    <section className="paper risk-panel">
      <h2>设置策略阈值</h2>
      {!draft && (
        <button className="plain-button" type="button" onClick={start}>
          编辑止盈止损
        </button>
      )}
      {draft && (
        <form onSubmit={submit}>
          <div className="risk-fields">
            {(["stopLoss", "takeProfit"] as const).map((key) => (
              <label key={key}>
                {key === "stopLoss" ? "止损价（元）" : "止盈价（元）"}
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={busy}
                  value={draft[key]}
                  maxLength={17}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              </label>
            ))}
          </div>
          <p>可单独设置一项，留空即撤销该项。</p>
          <label className="risk-reason">
            变更原因
            <textarea
              required
              rows={2}
              disabled={busy}
              value={draft.reason}
              maxLength={1000}
              onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
            />
          </label>
          {!allowed && <p role="alert">当前没有可核实的策略持仓，无法保存这份草稿。</p>}
          {(blocked || conflict) && (
            <div role="alert">
              <p>规则或持仓已变化。草稿已保留，请核对当前持仓及上方最新规则。</p>
              {allowed && openingCycle.current !== data.cycleId && (
                <p>该策略已进入新的持仓周期。请取消旧草稿，再为新持仓设置阈值。</p>
              )}
              {allowed && data.revision && conflict && openingCycle.current === data.cycleId && (
                <button
                  type="button"
                  onClick={() => {
                    const latest = {
                      stopLoss: data.rule?.stopLoss ?? "",
                      takeProfit: data.rule?.takeProfit ?? "",
                    };
                    setDraft({
                      ...draft,
                      expectedRevision: data.revision!,
                      stopLoss:
                        draft.stopLoss === originalPrices.current.stopLoss ? latest.stopLoss : draft.stopLoss,
                      takeProfit:
                        draft.takeProfit === originalPrices.current.takeProfit
                          ? latest.takeProfit
                          : draft.takeProfit,
                    });
                    originalPrices.current = latest;
                    setBlocked(false);
                    setError("");
                  }}
                >
                  按当前版本继续编辑
                </button>
              )}
              <button type="button" onClick={refresh}>
                重新读取当前规则
              </button>
            </div>
          )}
          <div className="risk-actions">
            <button className="primary" disabled={busy || !allowed || conflict || blocked} type="submit">
              {busy ? "正在保存…" : !draft.stopLoss && !draft.takeProfit ? "确认清除阈值" : "保存阈值"}
            </button>
            {(draft.stopLoss || draft.takeProfit) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setDraft({ ...draft, stopLoss: "", takeProfit: "" })}
              >
                清空两项价格
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setDraft(undefined);
                setError("");
                setBlocked(false);
              }}
            >
              取消编辑
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="error-note" role="alert">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
function RiskDetail({ scope }: { scope: RiskScope }) {
  const read = useMonitorSnapshot<RiskData>(riskPath(scope), !scope.cutoff);
  const data = read.data;
  if (data && !inRiskScope(data, scope))
    return <p role="alert">返回的策略、账户或历史截止时刻与所选范围不符。</p>;
  return (
    <>
      {read.error && (
        <p role="alert">
          {read.error}{" "}
          <button type="button" onClick={read.refresh}>
            重新读取
          </button>
        </p>
      )}
      {!data && !read.error && <p role="status">正在读取持仓风控…</p>}
      {data && (
        <>
          <RiskReading data={data} />
          {!scope.cutoff && <RiskEditor data={data} scope={scope} refresh={read.refresh} />}
          <RiskHistory data={data} scope={scope} />
        </>
      )}
    </>
  );
}
function RiskStrategies({ scope, back, section }: { scope: RiskScope; back: string; section?: RiskSection }) {
  const data = useMonitorSnapshot<Portfolio>(
    scope.cutoff
      ? null
      : "/api/research/portfolio?" + new URLSearchParams({ mode: scope.mode, asOf: shanghaiToday() }),
    false,
  );
  if (scope.cutoff) return <p>请从历史持仓列表选择具体策略，以查看该时点的归档。</p>;
  const all = (data.data?.strategyPositions ?? []).filter((s) => s.symbol === scope.symbol);
  return (
    <section className="paper risk-panel">
      <h2>{scope.symbol} · 选择策略</h2>
      <p>{accountName(scope.mode)}</p>
      {data.error && (
        <p role="alert">
          {data.error}{" "}
          <button type="button" onClick={data.refresh}>
            重新读取
          </button>
        </p>
      )}
      {!data.data && !data.error && <p role="status">正在读取策略仓位…</p>}
      {data.data &&
        (all.length ? (
          <ul>
            {all.map((s) => (
              <li key={s.strategy}>
                <a href={riskHref({ ...scope, strategy: s.strategy }, back, section)}>{s.strategy}</a> ·{" "}
                {s.quantity == null ? "数量待核实" : s.quantity + " 股"}
              </li>
            ))}
          </ul>
        ) : (
          <p>该股没有策略持仓记录。</p>
        ))}
    </section>
  );
}
export default function PositionRisk({ hash }: { hash: string }) {
  const params = new URLSearchParams(hash.slice(1)),
    scope = parseRisk(params),
    selected = params.get("section") ?? params.get("focus"),
    section = selected === "disclosures" || selected === "announcements" ? selected : undefined,
    back = allowedBack(params.get("back")) || "#view=portfolio";
  return (
    <div className="risk-desk">
      <a href={back}>返回{back.includes("view=monitor") ? "驾驶舱" : "交易复盘与组合"}</a>
      <header className="page-title">
        <h1>持仓风险监控</h1>
      </header>
      {!scope ? (
        <p role="alert">风控链接缺少有效的账户、证券或历史截止时刻。</p>
      ) : (
        <>
          {scope.cutoff && (
            <p className="risk-boundary">
              历史只读 · 观察日 {scope.cutoff.asOf} · 知识截止 {moment(scope.cutoff.knownAt)}
            </p>
          )}
          {scope.strategy ? (
            <div className="risk-desk" key={riskPath(scope)}>
              <nav className="risk-sections" aria-label="策略风险监控">
                <a href={riskHref(scope, back)} aria-current={!section ? "page" : undefined}>
                  止盈止损与动态退出
                </a>
                <a href={riskHref(scope, back, "disclosures")} aria-current={section === "disclosures" ? "page" : undefined}>
                  重大风险披露
                </a>
                <a href={riskHref(scope, back, "announcements")} aria-current={section === "announcements" ? "page" : undefined}>
                  持仓重大公告
                </a>
              </nav>
              {section === "announcements" ? <PortfolioAnnouncements scope={scope} /> :
                section === "disclosures" ? <PortfolioDisclosures scope={scope} /> : (
                <>
                  <RiskDetail scope={scope} />
                  <DynamicExit scope={scope} />
                </>
              )}
            </div>
          ) : (
            <RiskStrategies scope={scope} back={back} section={section} />
          )}
        </>
      )}
    </div>
  );
}

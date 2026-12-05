import { useEffect, useRef, useState } from "react";
import { type ResearchSession, sessionHref, sessionsApi } from "./session-data";
import { request, taskHref } from "./task-data";
import { priceText } from "./risk-data";
import { exitConditions } from "./dynamic-exit-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import { FillTerms, isFillTerms } from "./TradeCorrections";
import { isDistributionPreview } from "./distribution-data";
import { DistributionAllocation } from "./DistributionAllocation";

const states = { pending: "待确认", confirmed: "已确认", rejected: "已拒绝", expired: "已过期" };
type Proposal = {
  id: string;
  sessionId: string;
  runId: string;
  operation:
    | "record_trade"
    | "correct_trade"
    | "record_cash_flow"
    | "record_distribution"
    | "set_stop_loss"
    | "set_take_profit"
    | "set_dynamic_exit";
  status: keyof typeof states;
  payload: Record<string, unknown>;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  resultId: string | null;
};
type Page = { proposals: Proposal[]; nextOffset: number | null };
const operations = {
  record_trade: "实际成交",
  correct_trade: "成交更正",
  record_cash_flow: "资金流水",
  record_distribution: "分红送转",
  set_stop_loss: "止损价调整",
  set_take_profit: "止盈价调整",
  set_dynamic_exit: "动态退出条件调整",
};
const kinds = { opening: "期初资金", deposit: "转入资金", withdrawal: "转出资金" };
function value(payload: Proposal["payload"], field: string) {
  const raw = payload[field];
  return raw === null || raw === undefined || raw === "" ? "未提供" : String(raw);
}
function account(mode: unknown) {
  return mode === "offline" ? "离线账户（人民币）" : mode === "tushare" ? "正式账户（人民币）" : "账户未识别";
}

export function ProposalReview({
  item,
  scope,
  archived,
  pending,
  decide,
}: {
  item: Proposal;
  scope: string;
  archived: boolean;
  pending: boolean;
  decide: (item: Proposal, decision: "confirm" | "reject") => void;
}) {
  const trade = item.operation === "record_trade";
  const correction = item.operation === "correct_trade";
  const payload = item.payload;
  const distribution = item.operation === "record_distribution";
  const allocation = distribution && isDistributionPreview(payload) ? payload : null;
  const completeCorrection =
    isFillTerms(payload.previous) &&
    (payload.replacement === null || isFillTerms(payload.replacement)) &&
    typeof payload.tradeId === "string" &&
    Number.isInteger(payload.expectedRevision) &&
    typeof payload.reason === "string" &&
    Boolean(payload.reason.trim());
  const risk = item.operation === "set_stop_loss" || item.operation === "set_take_profit";
  const dynamic = item.operation === "set_dynamic_exit";
  const dynamicCondition =
    payload.condition == null
      ? "清除条件"
      : (exitConditions[String(payload.condition) as keyof typeof exitConditions] ??
        String(payload.condition));
  const source =
    dynamic && payload.source && typeof payload.source === "object"
      ? (payload.source as Record<string, unknown>)
      : null;
  const threshold = (field: string) =>
    payload[field] === null
      ? "未设置"
      : payload[field] === undefined
        ? "未记录"
        : priceText(String(payload[field]));
  const direction =
    payload.side === "buy" ? "买入" : payload.side === "sell" ? "卖出" : value(payload, "side");
  const kind = kinds[payload.kind as keyof typeof kinds] ?? value(payload, "kind");
  const fields = [
    ["账户", account(payload.mode)],
    ...(distribution ? [
      ["证券", value(payload, "symbol")],
      ["股权登记日", value(payload, "recordDate")],
      ["实际到账日", value(payload, "creditDate")],
      ["到账净现金（元）", value(payload, "cashAmount")],
      ["到账送转股数", value(payload, "bonusShares")],
      ["券商流水凭据", value(payload, "reference")],
    ] : correction
      ? [
          ["成交编号", value(payload, "tradeId")],
          ["标的", value(payload, "symbol")],
          ["策略", value(payload, "strategy")],
          ["依据版本", value(payload, "expectedRevision")],
          ["更正原因", value(payload, "reason")],
        ]
      : dynamic
        ? [
            ["标的", value(payload, "symbol")],
            ["策略", value(payload, "strategy")],
            ["研究观察日", value(payload, "asOf")],
            ["拟调整为", dynamicCondition],
            ["来源框架实例", payload.instanceId == null ? "无" : value(payload, "instanceId")],
            ["依据", source ? "引用已完成报告" : "人工说明"],
            ...(source
              ? [
                  ["来源轮次", value(source, "runId")],
                  ["来源证据", value(source, "evidenceId")],
                ]
              : []),
            ["人工说明", value(payload, "reason")],
            ["持仓周期", value(payload, "cycleId")],
            ["依据版本", value(payload, "expectedRevision")],
          ]
        : risk
          ? [
              ["标的", value(payload, "symbol")],
              ["策略", value(payload, "strategy")],
              ["研究观察日", value(payload, "asOf")],
              ["原阈值", threshold("previousPrice")],
              ["拟调整至", threshold("price")],
              ["生效后的止损价（未复权）", threshold("stopLoss")],
              ["生效后的止盈价（未复权）", threshold("takeProfit")],
              ["变更原因", value(payload, "reason")],
              ["持仓周期", value(payload, "cycleId")],
              ["依据版本", value(payload, "expectedRevision")],
            ]
          : trade
            ? [
                ["标的", value(payload, "symbol")],
                ["策略", value(payload, "strategy")],
                ["方向", direction],
                ["实际成交时间（上海）", `${value(payload, "date")} ${value(payload, "time")}`],
                ["股数", value(payload, "quantity")],
                ["成交价（元）", value(payload, "price")],
                ["费用（元）", value(payload, "fees")],
                ["成交理由", value(payload, "judgment")],
              ]
            : [
                ["资金类型", kind],
                ["发生日期（上海）", value(payload, "date")],
                ["金额（元）", value(payload, "amount")],
                ["备注", value(payload, "note")],
              ]),
    ["提案时间", item.requestedAt],
    ["到期时间", item.expiresAt],
    ...(item.decidedAt ? [["处理时间", item.decidedAt]] : []),
    ...(item.resultId ? [[risk || dynamic ? "规则修订编号" : "入账记录编号", item.resultId]] : []),
  ];
  const inSession = scope === item.sessionId;
  return (
    <details className="session-proposal">
      <summary>
        {states[item.status]} · {operations[item.operation] || item.operation} ·{" "}
        {distribution
          ? `${value(payload, "symbol")} · 净现金 ${value(payload, "cashAmount")} 元 · 送转 ${value(payload, "bonusShares")} 股`
          : correction
          ? value(payload, "symbol") + " · " + (payload.replacement === null ? "作废" : "修改交割明细")
          : dynamic
            ? value(payload, "symbol") + " · " + value(payload, "strategy") + " · " + dynamicCondition
            : risk
              ? value(payload, "symbol") +
                " · " +
                value(payload, "strategy") +
                " · " +
                threshold("previousPrice") +
                " → " +
                threshold("price")
              : trade
                ? `${value(payload, "symbol")} ${direction} ${value(payload, "quantity")} 股`
                : `${kind} ${value(payload, "amount")} 元`}
      </summary>
      <dl className="session-proposal-fields">
        {fields.map(([name, text]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      {distribution && (allocation
        ? <DistributionAllocation item={allocation}/>
        : <p role="alert">提案缺少可核对的到账明细或策略分摊。</p>)}
      {correction && (
        <>
          <p>
            更正前 · {isFillTerms(payload.previous) ? <FillTerms fill={payload.previous} /> : "缺少原始明细"}
          </p>
          <p>
            更正后 ·{" "}
            {payload.replacement === null ? (
              "作废整笔成交"
            ) : isFillTerms(payload.replacement) ? (
              <FillTerms fill={payload.replacement} />
            ) : (
              "缺少拟更正明细"
            )}
          </p>
        </>
      )}
      {source && typeof source.runId === "string" && inSession && (
        <a className="text-action" href={taskHref(source.runId, "report")}>
          查看条件依据报告
        </a>
      )}
      {inSession && item.runId && (
        <a className="text-action" href={sessionHref({ session: scope, run: item.runId })}>
          查看来源研究
        </a>
      )}
      <details>
        <summary>查看提案原始参数</summary>
        <pre>{JSON.stringify(payload, null, 2)}</pre>
      </details>
      {inSession && item.status === "pending" && operations[item.operation] && (
        <div className="session-decision">
          {!archived && (!correction || completeCorrection) && (!distribution || allocation) && (
            <>
              <p>
                {distribution ? (
                  "请核对券商实收金额、股数和分摊明细。确认后计入到账日的账户资金与各策略持仓。"
                ) : correction ? (
                  "确认后将记录本次更正并按修订后的交割记录重算持仓与现金。"
                ) : dynamic ? (
                  "确认后按所示框架条件监控本次持仓周期，触发时记录退出提醒。"
                ) : risk ? (
                  "确认后将按以上价格更新该策略当前持仓周期的风控规则。"
                ) : (
                  <>
                    确认后将以上明细写入{account(payload.mode)}的{trade ? "成交流水" : "资金流水"}。
                  </>
                )}
              </p>
              <button
                className="primary"
                type="button"
                disabled={pending}
                onClick={() => decide(item, "confirm")}
              >
                {risk || dynamic || correction ? "确认" : "确认登记"}
                {operations[item.operation]}
              </button>
            </>
          )}
          <button
            className="plain-button"
            type="button"
            disabled={pending}
            onClick={() => decide(item, "reject")}
          >
            拒绝提案
          </button>
        </div>
      )}
    </details>
  );
}

export function SessionProposals({
  session,
  onDecision,
}: {
  session: ResearchSession;
  onDecision: () => void;
}) {
  const [status, setStatus] = useState<keyof typeof states>("pending");
  const [offset, setOffset] = useState(0);
  const [pending, setPending] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const base = `${sessionsApi}/${encodeURIComponent(session.id)}/proposals`;
  const result = useMonitorSnapshot<Page>(`${base}?status=${status}&offset=${offset}&limit=20`, true);
  async function decide(item: Proposal, decision: "confirm" | "reject") {
    if (
      active.current ||
      (decision === "confirm" && session.archivedAt) ||
      item.sessionId !== session.id ||
      item.status !== "pending"
    )
      return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError("");
    setReceipt("");
    try {
      const saved = await request<Proposal>(`${base}/${encodeURIComponent(item.id)}/${decision}`, {
        method: "POST",
        headers: { "X-Research-Decision": "user" },
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setReceipt(
          `${operations[saved.operation]}提案${states[saved.status]}。${saved.resultId ? `记录编号 ${saved.resultId}` : ""}`,
        );
        onDecision();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "提案处理失败。");
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
        result.refresh();
      }
      active.current = null;
    }
  }
  return (
    <section className="paper session-runs">
      <h2>待办与入账提案</h2>
      <label className="session-asof">
        处理状态{" "}
        <select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as keyof typeof states);
            setOffset(0);
          }}
        >
          {Object.entries(states).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {receipt && <p role="status">{receipt}</p>}
      {(error || result.error) && (
        <p role="alert" className="error-note">
          {error || result.error}{" "}
          <button
            type="button"
            onClick={() => {
              setError("");
              result.refresh();
            }}
          >
            刷新提案
          </button>
        </p>
      )}
      {!result.data && !result.error && <p role="status">正在读取提案…</p>}
      {result.data?.proposals.map((item) => (
        <ProposalReview
          key={item.id}
          item={item}
          scope={session.id}
          archived={Boolean(session.archivedAt)}
          pending={pending}
          decide={(item, decision) => void decide(item, decision)}
        />
      ))}
      {result.data?.proposals.length === 0 && <p>当前页没有{states[status]}的提案。</p>}
      {(offset > 0 || result.data?.nextOffset != null) && (
        <nav className="history-pages" aria-label="提案分页">
          {offset > 0 && (
            <button type="button" onClick={() => setOffset(Math.max(0, offset - 20))}>
              上一页
            </button>
          )}
          {result.data?.nextOffset != null && (
            <button type="button" onClick={() => setOffset(result.data?.nextOffset ?? offset)}>
              下一页
            </button>
          )}
        </nav>
      )}
    </section>
  );
}

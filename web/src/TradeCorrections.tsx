import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { shanghaiToday } from "./dataset-query";
import { type Trade, useSnapshot } from "./review-data";
import { HttpError, request } from "./task-data";

type Audit = {
  tradeId: string;
  revision: number;
  original: Trade;
  corrections: {
    revision: number;
    recordedAt: string;
    reason: string;
    previous: Trade;
    replacement: Trade | null;
  }[];
};
type Intent = { body: string; key: string };
export function correctionIntent(
  trade: Trade,
  revision: number,
  form: FormData,
  voided: boolean,
  prior?: Intent,
) {
  const field = (name: string) => String(form.get(name) ?? "").trim();
  const reason = field("reason");
  if (!reason) throw Error("请填写更正原因。");
  const replacement = voided
    ? null
    : {
        mode: trade.mode,
        symbol: trade.symbol,
        strategy: trade.strategy,
        sessionId: trade.sessionId,
        taskId: trade.taskId,
        evidence: trade.evidence,
        date: field("date"),
        time: field("time"),
        side: field("side"),
        quantity: Number(field("quantity")),
        price: field("price"),
        fees: field("fees"),
        judgment: field("judgment"),
      };
  const body = JSON.stringify({ expectedRevision: revision, reason, replacement });
  return prior?.body === body ? prior : { key: crypto.randomUUID(), body };
}

// Used for both the recorded history and the exact before/after terms frozen in a proposal.
type Terms = Pick<Trade, "side" | "date" | "time" | "quantity" | "judgment"> & {
  price: string | number;
  fees: string | number;
};
export function isFillTerms(value: unknown): value is Terms {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (
    (f.side === "buy" || f.side === "sell") &&
    typeof f.date === "string" &&
    typeof f.time === "string" &&
    typeof f.quantity === "number" &&
    (typeof f.price === "string" || typeof f.price === "number") &&
    (typeof f.fees === "string" || typeof f.fees === "number") &&
    typeof f.judgment === "string"
  );
}
export function FillTerms({ fill }: { fill: Terms }) {
  return (
    <span>
      {fill.date} {fill.time}（上海） · {fill.side === "buy" ? "买入" : "卖出"} {fill.quantity} 股 · 成交价{" "}
      {fill.price} 元 · 费用 {fill.fees} 元{fill.judgment && " · " + fill.judgment}
    </span>
  );
}

export function CorrectionHistory({ history }: { history: Audit }) {
  return (
    <section>
      <h3>成交修订记录</h3>
      <ol className="trade-revisions">
        <li>
          <strong>版本 1 · 原始记录</strong> {history.original.recordedAt ?? "录入时刻未记录"}
          <p>
            <FillTerms fill={history.original} />
          </p>
        </li>
        {history.corrections.map((event) => (
          <li key={event.revision}>
            <strong>
              版本 {event.revision} · {event.replacement ? "更正" : "作废"}
            </strong>{" "}
            {event.recordedAt}
            <p>更正原因 · {event.reason}</p>
            <p>
              更正前 · <FillTerms fill={event.previous} />
            </p>
            {event.replacement && (
              <p>
                更正后 · <FillTerms fill={event.replacement} />
              </p>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function CorrectionForm({
  fill,
  revision,
  path,
  reload,
  onSaved,
}: {
  fill: Trade;
  revision: number;
  path: string;
  reload: () => void;
  onSaved: () => void;
}) {
  const [voided, setVoided] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const prior = useRef<Intent | undefined>(undefined);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError("");
    setConflict(false);
    try {
      const intent = correctionIntent(
        fill,
        revision,
        new FormData(event.currentTarget),
        voided,
        prior.current,
      );
      prior.current = intent;
      setBusy(true);
      await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key },
        body: intent.body,
      });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交失败");
      setConflict(e instanceof HttpError && e.status === 409);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="review-form" onSubmit={submit}>
      <label className="review-wide">
        更正方式
        <select value={voided ? "void" : "replace"} onChange={(e) => setVoided(e.target.value === "void")}>
          <option value="replace">修改交割明细</option>
          <option value="void">作废整笔成交</option>
        </select>
      </label>
      {!voided && (
        <>
          <label>
            成交日期
            <input type="date" name="date" defaultValue={fill.date} max={shanghaiToday()} required />
          </label>
          <label>
            成交时间（上海）
            <input type="time" step="1" name="time" defaultValue={fill.time} required />
          </label>
          <label>
            方向
            <select name="side" defaultValue={fill.side}>
              <option value="buy">买入</option>
              <option value="sell">卖出</option>
            </select>
          </label>
          <label>
            成交数量（股）
            <input
              type="number"
              name="quantity"
              defaultValue={fill.quantity}
              min="1"
              max="1000000000"
              step="1"
              required
            />
          </label>
          <label>
            成交价（元）
            <input type="number" name="price" defaultValue={fill.price} min="0.0001" step="0.0001" required />
          </label>
          <label>
            实际费用（元）
            <input type="number" name="fees" defaultValue={fill.fees} min="0" step="0.01" required />
          </label>
          <label className="review-wide">
            当时的判断与依据
            <textarea name="judgment" defaultValue={fill.judgment} maxLength={2000} />
          </label>
        </>
      )}
      {voided && (
        <p className="review-wide">
          作废后按剩余有效成交重算资金与持仓，原始记录和作废原因保留在修订记录中。
        </p>
      )}
      <label className="review-wide">
        更正原因
        <textarea name="reason" required maxLength={2000} />
      </label>
      {error && (
        <p role="alert" className="review-wide">
          {error}{" "}
          {conflict && (
            <button type="button" onClick={reload}>
              重新读取成交版本
            </button>
          )}
        </p>
      )}
      <button type="submit" className="primary" disabled={busy}>
        {busy ? "正在保存…" : voided ? "确认作废此笔成交" : "保存成交更正"}
      </button>
    </form>
  );
}

export function TradeCorrections({
  tradeId,
  mode,
  onClose,
  onSaved,
}: {
  tradeId: string;
  mode: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    title = useId();
  const [refresh, setRefresh] = useState(0),
    [receipt, setReceipt] = useState("");
  const path = "/api/research/portfolio/trades/" + encodeURIComponent(tradeId) + "/corrections";
  const result = useSnapshot<Audit>(path, refresh);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  const history = result.data,
    last = history?.corrections.at(-1);
  const current = last ? last.replacement : history?.original;
  return (
    <dialog ref={dialog} aria-labelledby={title} className="trade-correction-dialog" onCancel={onClose}>
      <header>
        <h2 id={title}>成交更正与记录</h2>
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </header>
      <p>成交编号 · {tradeId}</p>
      {receipt && <p role="status">{receipt}</p>}
      {result.error ? (
        <p role="alert">
          {result.error}{" "}
          <button type="button" onClick={() => setRefresh((n) => n + 1)}>
            重试
          </button>
        </p>
      ) : !history ? (
        <p role="status">正在读取修订记录…</p>
      ) : history.tradeId !== tradeId || history.original.mode !== mode ? (
        <p role="alert">返回的成交与所选账户或编号不符。</p>
      ) : (
        <>
          <p>
            {history.original.symbol} · {history.original.strategy} ·{" "}
            {mode === "offline" ? "离线演练" : "正式账户"}
          </p>
          <CorrectionHistory history={history} />
          {current && (
            <section>
              <h3>更正版本 {history.revision} 的成交</h3>
              <CorrectionForm
                key={history.revision}
                fill={current}
                revision={history.revision}
                path={path}
                reload={() => {
                  setReceipt("");
                  setRefresh((n) => n + 1);
                }}
                onSaved={() => {
                  setReceipt("成交修订已保存。");
                  setRefresh((n) => n + 1);
                  onSaved();
                }}
              />
            </section>
          )}
        </>
      )}
    </dialog>
  );
}

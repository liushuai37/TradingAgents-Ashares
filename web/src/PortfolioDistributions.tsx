import { type FormEvent, useEffect, useRef, useState } from "react";
import { momentText } from "./cockpit/cockpit-data";
import { type Boundary, DistributionAllocation } from "./DistributionAllocation";
import { shanghaiToday } from "./dataset-query";
import {
  type Distribution,
  type DistributionInput,
  type DistributionPreview,
  distributionInput,
  distributionIntent,
  distributionsApi,
  matchesDistribution,
} from "./distribution-data";
import { InstrumentPicker } from "./InstrumentPicker";
import { HttpError, request } from "./task-data";

export function DistributionHistory({ events, boundary }: { events: Distribution[]; boundary: Boundary }) {
  const [requestedPage, setPage] = useState(0);
  const size = 10;
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(events.length / size) - 1));
  return (
    <section aria-label="已入账分红送转">
      <h3>已入账分红送转</h3>
      {events.length === 0 ? (
        <p className="muted">截至所选时点没有已入账的分红送转。</p>
      ) : (
        events.slice(page * size, (page + 1) * size).map((item) => (
          <details key={item.id} className="distribution-receipt">
            <summary>
              {item.creditDate} · {item.symbol} · 净现金 {item.cashAmount} 元 · 送转 {item.bonusShares} 股
            </summary>
            <p>
              登记日 {item.recordDate} · 合计 {item.totalRecordShares} 股 · 券商流水凭据 {item.reference}
            </p>
            <DistributionAllocation item={item} boundary={boundary} />
            <p className="muted">
              录入时间（上海） <time dateTime={item.recordedAt}>{momentText(item.recordedAt)}</time> · 编号{" "}
              {item.id}
            </p>
          </details>
        ))
      )}
      {events.length > size && (
        <nav className="history-pages" aria-label="到账记录翻页">
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <span>
            第 {page + 1} / {Math.ceil(events.length / size)} 页
          </span>
          <button
            type="button"
            disabled={(page + 1) * size >= events.length}
            onClick={() => setPage(page + 1)}
          >
            下一页
          </button>
        </nav>
      )}
    </section>
  );
}

export function DistributionEntry({
  mode,
  onSaved,
}: {
  mode: DistributionInput["mode"];
  onSaved: (day: string) => void;
}) {
  const today = shanghaiToday();
  const [symbol, setSymbol] = useState("");
  const [preview, setPreview] = useState<DistributionPreview>();
  const [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState(""),
    [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const previous = useRef<ReturnType<typeof distributionIntent> | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  function edited() {
    setPreview(undefined);
    setFeedback("");
    setError("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const controller = new AbortController();
    pending.current = controller;
    setError("");
    setFeedback("");
    setBusy(true);
    try {
      const input = distributionInput(mode, symbol, new FormData(form), today);
      const opts = {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
      };
      if (preview && matchesDistribution(preview, input)) {
        const intent = distributionIntent(preview, previous.current);
        previous.current = intent;
        const saved = await request<Distribution>(distributionsApi, {
          ...opts,
          headers: { ...opts.headers, "Idempotency-Key": intent.key },
          body: intent.body,
        });
        if (controller.signal.aborted) return;
        if (!saved.id || !matchesDistribution(saved, input))
          throw Error("到账回执与本次输入不符，请核对入账记录。");
        setFeedback(`${saved.symbol} 分红送转已入账 · ${saved.creditDate} · 凭据 ${saved.reference}`);
        setPreview(undefined);
        setSymbol("");
        form.reset();
        previous.current = undefined;
        onSaved(saved.creditDate);
      } else {
        const next = await request<DistributionPreview>(distributionsApi + "/preview", {
          ...opts,
          body: JSON.stringify(input),
        });
        if (controller.signal.aborted) return;
        if (!matchesDistribution(next, input)) throw Error("分摊结果与券商实际到账明细不符，请重新核对。");
        setPreview(next);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if (e instanceof HttpError && e.status === 409) setPreview(undefined);
        setError(e instanceof Error ? e.message : "分红送转操作失败。");
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <section className="paper review-section" aria-labelledby="distribution-title">
      <h2 id="distribution-title">记录分红送转</h2>
      <p>按券商交割记录填写实际到账净现金与送转股数，分配比例取股权登记日收盘的各策略持股。</p>
      <form onSubmit={submit} onChange={edited}>
        <fieldset className="review-form distribution-fields" disabled={busy} aria-label="券商到账明细">
          {mode === "tushare" ? (
            <InstrumentPicker
              id="distribution-symbol"
              label="分红证券"
              kind="stock"
              value={symbol}
              required
              onChange={(s) => {
                setSymbol(s);
                edited();
              }}
            />
          ) : (
            <label>
              分红证券
              <input
                value={symbol}
                required
                pattern="[0-9]{6}\.(SH|SZ|BJ)"
                placeholder="如 601398.SH"
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              />
            </label>
          )}
          <label>
            股权登记日
            <input type="date" name="recordDate" required max={today} />
          </label>
          <label>
            实际到账日
            <input type="date" name="creditDate" required max={today} />
          </label>
          <label>
            到账净现金（元）
            <input type="number" name="cashAmount" required min="0" step="0.01" defaultValue="0.00" />
          </label>
          <label>
            到账送转股数
            <input
              type="number"
              name="bonusShares"
              required
              min="0"
              max="1000000000"
              step="1"
              defaultValue="0"
            />
          </label>
          <label>
            券商流水凭据
            <input required name="reference" maxLength={160} placeholder="交割单流水号或到账凭据" />
          </label>
        </fieldset>
        {preview && <DistributionAllocation item={preview} />}
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        {feedback && <p role="status">{feedback}</p>}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? (preview ? "正在入账…" : "正在计算…") : preview ? "确认按此分摊入账" : "预览策略分摊"}
        </button>
      </form>
    </section>
  );
}

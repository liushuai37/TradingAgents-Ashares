import { useEffect, useRef, useState, type FormEvent } from "react";
import { HttpError, request, taskHref } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import { riskPath, type RiskScope } from "./risk-data";
import {
  choiceLabel,
  exitChange,
  exitConditions,
  requiresExitReason,
  type ExitData,
  type ExitDraft,
  type ExitSource,
} from "./dynamic-exit-data";

function SourcePick({
  scope,
  draft,
  update,
  disabled,
}: {
  scope: RiskScope;
  draft: ExitDraft;
  update: (v: Partial<ExitDraft>) => void;
  disabled: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const sources = useMonitorSnapshot<{ items: ExitSource[]; nextOffset: number | null }>(
    riskPath(scope, offset, "exit-condition/sources") +
      "&" +
      new URLSearchParams({ instanceId: draft.instanceId }),
    false,
  );
  const rows = sources.data?.items ?? [];
  const selected = rows.find((r) => r.runId === draft.runId && r.evidenceId === draft.evidenceId);
  return (
    <div className="exit-source-pick">
      <label>
        引用该实例的已完成报告
        <select
          aria-label="引用该实例的已完成报告"
          disabled={disabled}
          value={selected ? JSON.stringify([selected.runId, selected.evidenceId]) : ""}
          onChange={(e) => {
            if (!e.target.value) {
              update({ runId: "", evidenceId: "" });
              return;
            }
            const [runId, evidenceId] = JSON.parse(e.target.value);
            update({ runId, evidenceId });
          }}
        >
          <option value="">选择报告或填写下方编号</option>
          {rows.map((row) => (
            <option
              key={JSON.stringify([row.runId, row.evidenceId])}
              value={JSON.stringify([row.runId, row.evidenceId])}
            >
              {row.runDate} · {row.runId.slice(0, 12)} · {row.evidenceId} · 观察日 {row.asOf}
            </option>
          ))}
        </select>
      </label>
      {sources.error && (
        <p role="alert">
          {sources.error}{" "}
          <button type="button" onClick={sources.refresh}>
            重新读取报告
          </button>
        </p>
      )}
      {!sources.error && !sources.data && <p role="status">正在查找引用该观察的报告…</p>}
      {sources.data && !rows.length && <p>本页没有符合条件的报告。</p>}
      {(offset > 0 || sources.data?.nextOffset != null) && (
        <nav className="risk-actions" aria-label="依据报告翻页">
          {offset > 0 && (
            <button type="button" onClick={() => setOffset(Math.max(0, offset - 20))}>
              上一页报告
            </button>
          )}
          {sources.data?.nextOffset != null && (
            <button type="button" onClick={() => setOffset(sources.data!.nextOffset!)}>
              下一页报告
            </button>
          )}
        </nav>
      )}
      <div className="risk-fields">
        <label>
          来源报告轮次编号
          <input
            required
            maxLength={128}
            disabled={disabled}
            value={draft.runId}
            onChange={(e) => update({ runId: e.target.value, evidenceId: "" })}
          />
        </label>
        <label>
          证据编号（可选）
          <input
            maxLength={100}
            disabled={disabled}
            value={draft.evidenceId}
            onChange={(e) => update({ evidenceId: e.target.value })}
          />
        </label>
      </div>
      {selected && <a href={taskHref(selected.runId, "report")}>查看所选原报告</a>}
    </div>
  );
}

export function DynamicExitEditor({
  data,
  scope,
  refresh,
}: {
  data: ExitData;
  scope: RiskScope;
  refresh: () => void;
}) {
  const [draft, setDraft] = useState<ExitDraft>(),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [blockedRead, setBlockedRead] = useState<ExitData>(),
    [previousRevision, setPreviousRevision] = useState<string>();
  const key = useRef<{ body: string; token: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  if (scope.cutoff) return null;
  const allowed = data.positionVerified && data.quantity > 0 && data.revision != null && data.cycleId != null;
  const conflict = Boolean(draft && (draft.expectedRevision !== data.revision || blockedRead === data));
  const sameCycle = draft?.cycleId === data.cycleId;
  function open() {
    if (!allowed) return;
    const r = data.rule;
    setDraft({
      expectedRevision: data.revision!,
      cycleId: data.cycleId!,
      instanceId: r?.instanceId ?? "",
      condition: r?.condition ?? "",
      sourceMode: r?.source ? "report" : "manual",
      runId: r?.source?.runId ?? "",
      evidenceId: r?.source?.evidenceId ?? "",
      reason: "",
    });
    setError("");
    setBlockedRead(undefined);
    setMessage("");
  }
  function update(v: Partial<ExitDraft>) {
    setDraft((d) => d && { ...d, ...v });
    setError("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || !allowed || conflict || !sameCycle || active.current) return;
    let body: string;
    try {
      body = JSON.stringify(exitChange(draft, data.choices));
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const token = key.current?.body === body ? key.current.token : crypto.randomUUID();
    key.current = { body, token };
    const ctl = new AbortController();
    active.current = ctl;
    setBusy(true);
    setError("");
    try {
      await request(riskPath(scope, 0, "exit-condition"), {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": token,
          "X-Research-Decision": "user",
        },
        body,
        signal: ctl.signal,
      });
      if (!ctl.signal.aborted) {
        key.current = null;
        setPreviousRevision(draft.expectedRevision);
        setDraft(undefined);
        setMessage("动态退出条件已保存。");
        refresh();
      }
    } catch (e) {
      if (!ctl.signal.aborted) {
        setError(e instanceof Error ? e.message : "保存退出条件失败。");
        if (e instanceof HttpError && e.status === 409) {
          setBlockedRead(data);
          refresh();
        }
      }
    } finally {
      active.current = null;
      if (!ctl.signal.aborted) setBusy(false);
    }
  }
  if (!allowed && !draft) return null;
  const selected = data.choices.find((c) => c.instanceId === draft?.instanceId);
  return (
    <div className="exit-editor">
      {!draft && (
        <>
          <button
            type="button"
            className="plain-button"
            disabled={previousRevision === data.revision || (!data.choices.length && !data.rule?.condition)}
            onClick={open}
          >
            编辑动态退出条件
          </button>
          {!data.choices.length && (
            <p>
              当前没有支持退出条件的已启用实例。
              <a
                href={"#" + new URLSearchParams({ view: "monitor", symbol: scope.symbol, mode: scope.mode })}
              >
                查看个股框架配置
              </a>
            </p>
          )}
        </>
      )}
      {draft && (
        <form onSubmit={submit}>
          <div className="risk-fields">
            <label>
              来源框架实例
              <select
                aria-label="来源框架实例"
                disabled={busy}
                value={draft.instanceId}
                onChange={(e) => {
                  const id = e.target.value;
                  update({ instanceId: id, condition: "", runId: "", evidenceId: "", sourceMode: "manual" });
                }}
              >
                <option value="">选择实例</option>
                {draft.instanceId && !selected && (
                  <option disabled value={draft.instanceId}>
                    原实例已不可用 · {draft.instanceId.slice(0, 12)}
                  </option>
                )}
                {data.choices.map((c) => (
                  <option key={c.instanceId} value={c.instanceId}>
                    {choiceLabel(c)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              退出条件
              <select
                aria-label="退出条件"
                disabled={busy || !selected}
                value={draft.condition}
                onChange={(e) => update({ condition: e.target.value as ExitDraft["condition"] })}
              >
                <option value="">选择退出条件</option>
                {selected?.conditions.map((kind) => (
                  <option key={kind} value={kind}>
                    {exitConditions[kind] ?? kind}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {draft.instanceId && (
            <>
              <label className="exit-source-mode">
                设置依据
                <select
                  aria-label="设置依据"
                  disabled={busy}
                  value={draft.sourceMode}
                  onChange={(e) => update({ sourceMode: e.target.value === "report" ? "report" : "manual" })}
                >
                  <option value="manual">人工独立设置</option>
                  <option value="report">引用已完成报告</option>
                </select>
              </label>
              {draft.sourceMode === "report" && (
                <SourcePick
                  key={draft.instanceId}
                  scope={scope}
                  draft={draft}
                  update={update}
                  disabled={busy}
                />
              )}
            </>
          )}
          <label className="risk-reason">
            {requiresExitReason(draft) ? "退出条件设置或清除说明" : "报告补充说明（可选）"}
            <textarea
              required={requiresExitReason(draft)}
              maxLength={1000}
              rows={2}
              disabled={busy}
              value={draft.reason}
              onChange={(e) => update({ reason: e.target.value })}
            />
          </label>
          {!allowed && <p role="alert">持仓已变化，当前无法保存草稿。</p>}
          {conflict && (
            <div role="alert">
              <p>规则版本或持仓已变化，草稿已保留。请核对当前规则和依据。</p>
              {allowed && sameCycle && draft.expectedRevision !== data.revision ? (
                <button
                  type="button"
                  onClick={() => {
                    update({ expectedRevision: data.revision! });
                    setBlockedRead(undefined);
                  }}
                >
                  已核对，按当前版本继续
                </button>
              ) : allowed && !sameCycle ? (
                <p>该策略已重新建仓，请取消旧草稿并重新设置。</p>
              ) : null}{" "}
              <button type="button" onClick={refresh}>
                刷新退出条件
              </button>
            </div>
          )}
          <div className="risk-actions">
            <button
              type="submit"
              className="primary"
              disabled={
                busy || !allowed || conflict || !sameCycle || (!draft.instanceId && !data.rule?.condition)
              }
            >
              {busy ? "正在保存…" : draft.instanceId ? "保存动态退出条件" : "确认清除动态退出条件"}
            </button>
            {data.rule?.condition && draft.instanceId && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  update({ instanceId: "", condition: "", runId: "", evidenceId: "", sourceMode: "manual" })
                }
              >
                清除当前条件
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setDraft(undefined);
                setError("");
              }}
            >
              取消编辑退出条件
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="error-note">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}

import { type FormEvent, useRef, useState } from "react";
import { type AccountMode, momentText } from "../cockpit/cockpit-data";
import { sessionHref } from "../session-data";
import { request, statusText, taskHref } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { type FrameworkInstance, instanceTitle, canTrigger } from "./StockFrameworkInstances";
import { dragonLayers, sectorLayers, signalLabels, signalLayers, signalOperations, turtleLayers, type SignalCondition } from "./automatic-signal-labels";

type Settings = {
  strategy: string;
  triggerInstanceIds: string[];
  triggerConditions?: Record<string, SignalCondition>;
  researchInstanceIds: string[];
  cooldownMinutes: number;
  dailyBudget: number;
  notify: boolean;
};
type Rule = Settings & {
  mode: AccountMode;
  symbol: string;
  ruleId: string;
  enabled: boolean;
  enabledSince?: string | null;
  checkedAt?: string | null;
  lastError?: string | null;
};
type Signal = {
  id: string;
  ruleId: string;
  kind: string;
  operation: string;
  status: string;
  knownAt?: string | null;
  detectedAt: string;
  sessionId?: string | null;
  runId?: string | null;
  reason?: string | null;
  runStatus?: string | null;
  notificationStatus?: string | null;
};
type Response = { rules: Rule[]; instances: FrameworkInstance[]; events: Signal[];
  notificationConfiguration?: "disabled" | "configuration_required" | "ready" };

const empty: Settings = {
  strategy: "", triggerInstanceIds: [], researchInstanceIds: [], cooldownMinutes: 30, dailyBudget: 3,
  notify: false,
};
const statuses: Record<string, string> = {
  queued: "研究已入队", pending: "待处理", cooldown: "冷却期内", budget: "达到每日上限",
  withdrawn: "已撤回", disabled: "已停用", invalidated: "已失效", source_missing: "缺少触发证据",
};
const delivery: Record<string, string> = {
  sending: "投递中", sent: "邮件服务器已接收", retry: "等待重试",
  disabled: "未启用投递", waiting_report: "待发送", no_report: "无可投递报告",
};
function instanceNames(ids: string[], instances: FrameworkInstance[]) {
  return ids.map((id) => {
    const found = instances.find((i) => i.instanceId === id);
    return found ? instanceTitle(found) + (found.enabled ? "" : "（已停用）") : "历史实例 " + id.slice(0, 10);
  }).join("、");
}
function Scope({
  label, instances, ids, onChange,
}: {
  label: string; instances: FrameworkInstance[]; ids: string[]; onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset>
      <legend>{label}</legend>
      {instances.map((item) => {
        const selected = ids.includes(item.instanceId);
        return <label key={item.instanceId}>
          <input type="checkbox" checked={selected} disabled={!selected && ids.length >= 8}
            onChange={() => onChange(selected ? ids.filter((id) => id !== item.instanceId) : [...ids, item.instanceId])} />
          {instanceTitle(item)}
        </label>;
      })}
    </fieldset>
  );
}

export function TriggerConditions({ ids, instances, values = {}, onChange }: {
  ids: string[];
  instances: FrameworkInstance[];
  values?: Record<string, SignalCondition>;
  onChange: (values: Record<string, SignalCondition>) => void;
}) {
  if (!ids.length) return null;
  return <details>
    <summary>设置各实例的触发事件</summary>
    {ids.map(id => {
      const item = instances.find(i => i.instanceId === id);
      const turtle = item?.frameworkId === "turtle";
      const dragon = item?.frameworkId === "dragon-tiger";
      const sector = item?.frameworkId === "sector-rotation";
      const layers=sector ? sectorLayers : dragon ? dragonLayers : turtle ? turtleLayers : signalLayers;
      const condition = values[id] ?? {kinds:[...layers],operations:[...signalOperations]};
      const set = (next: SignalCondition) => onChange({...values, [id]: next});
      return <fieldset key={id} className="automatic-condition">
        <legend>{item ? instanceTitle(item) : id}</legend>
        <div role="group" aria-label={sector?"行业轮动事件":dragon?"披露事件类型":turtle?"海龟信号类型":"结构层"}>
          {layers.map(kind => <label key={kind}>
            <input type="checkbox" checked={condition.kinds.includes(kind)}
              disabled={condition.kinds.length === 1 && condition.kinds[0] === kind}
              onChange={e => set({...condition,kinds: e.target.checked ?
                [...condition.kinds,kind] : condition.kinds.filter(k => k !== kind)})}/>
            {signalLabels[kind]}
          </label>)}
        </div>
        <div role="group" aria-label="触发动作">
          {signalOperations.map(operation => <label key={operation}>
            <input type="checkbox" checked={condition.operations.includes(operation)}
              disabled={condition.operations.length === 1 && condition.operations[0] === operation}
              onChange={e => set({...condition,operations: e.target.checked ?
                [...condition.operations,operation] : condition.operations.filter(op => op !== operation)})}/>
            {sector ? (operation === "confirmed" ? "新确认" : "轮动信号修订") : dragon ? (operation === "confirmed" ? "新披露" : "已披露记录修订") : (operation === "confirmed" ? "新确认" : "已确认结构修订")}
          </label>)}
        </div>
      </fieldset>;
    })}
    <small>所选事件类型的撤回事件会记入触发记录。</small>
  </details>;
}

export function SignalHistory({ events, rules }: { events: Signal[]; rules: Rule[] }) {
  if (!events.length) return <p className="muted">该账户下的这只股票暂无触发记录。</p>;
  return <div className="collection-table-scroll"><table className="collection-table">
    <caption>最近触发记录 · 上海时间</caption>
    <thead><tr>{["检测时间", "策略", "框架事件", "处理结果", "研究执行", "报告邮件"].map(title => <th key={title} scope="col">{title}</th>)}</tr></thead>
    <tbody>{events.map(e => <tr key={e.id}>
      <td>{momentText(e.detectedAt)}</td>
      <td>{rules.find(r => r.ruleId === e.ruleId)?.strategy ?? e.ruleId}</td>
      <td>{signalLabels[e.kind] ?? e.kind} · {signalLabels[e.operation] ?? e.operation}
        {e.knownAt && <small>可知于 {momentText(e.knownAt)}</small>}
      </td>
      <td>{statuses[e.status] ?? e.status}{e.reason && <small>{e.reason}</small>}</td>
      <td>{e.runId ?
        <a href={taskHref(e.runId, e.runStatus === "succeeded" ? "report" : "overview")}>
          {e.runStatus ? statusText[e.runStatus as keyof typeof statusText] ?? e.runStatus : "查看执行"}
        </a> : "—"}
        {e.sessionId && <small><a href={sessionHref({ session: e.sessionId, run: e.runId ?? undefined })}>研究会话</a></small>}
      </td>
      <td>{e.notificationStatus ? delivery[e.notificationStatus] ?? e.notificationStatus : "—"}</td>
    </tr>)}</tbody>
  </table></div>;
}

function RulePanel({ symbol, mode }: { symbol: string; mode: AccountMode }) {
  const base = "/api/research/automatic/" + encodeURIComponent(symbol);
  const state = useMonitorSnapshot<Response>(base + "?mode=" + mode, true);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<Settings>(empty);
  const [showForm, setShowForm] = useState(false);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [pending, setPending] = useState(false);
  const guard = useRef(false);
  const data = state.data;
  const enabled = data?.instances.filter(item => item.enabled) ?? [];
  const triggers = enabled.filter(canTrigger);
  function edit(rule?: Rule) {
    setEditing(rule?.ruleId ?? null);
    setForm(rule ? { ...empty, strategy: rule.strategy, cooldownMinutes: rule.cooldownMinutes, dailyBudget: rule.dailyBudget,
      triggerInstanceIds: rule.triggerInstanceIds.filter(id => triggers.some(i => i.instanceId === id)),
      triggerConditions: rule.triggerConditions,
      researchInstanceIds: rule.researchInstanceIds.filter(id => enabled.some(i => i.instanceId === id)),
      notify: rule.notify } : empty);
    setShowForm(true);
    setFailure("");
    setNotice("");
  }
  async function mutate(rule?: Rule) {
    if (guard.current) return;
    guard.current = true;
    setPending(true);
    setNotice("");
    setFailure("");
    try {
      const conditions = Object.fromEntries(Object.entries(form.triggerConditions ?? {}).filter(([id]) => form.triggerInstanceIds.includes(id)));
      await request(base + (rule ? "/" + encodeURIComponent(rule.ruleId) : ""), {
        method: rule ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rule ? { enabled: !rule.enabled } : {
          mode, strategy: form.strategy.trim(), cooldownMinutes: form.cooldownMinutes, dailyBudget: form.dailyBudget,
          triggerInstanceIds: form.triggerInstanceIds, researchInstanceIds: form.researchInstanceIds,
          ...(Object.keys(conditions).length ? {triggerConditions:conditions} : {}),
          notify: form.notify,
        }),
      });
      setNotice(rule ? (rule.enabled ? "规则已停用。" : "规则已启用。") : "自动研究规则已保存。");
      if (!rule) setShowForm(false);
      state.refresh();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "规则保存失败。");
    } finally {
      guard.current = false;
      setPending(false);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!form.strategy.trim() || !form.triggerInstanceIds.length || !form.researchInstanceIds.length) return;
    void mutate();
  }
  const duplicate = !editing && data?.rules.some(r => r.strategy === form.strategy.trim());
  const eligible = (ids: string[], candidates:FrameworkInstance[]) => ids.length > 0 && ids.every(id => candidates.some(item => item.instanceId === id));
  return <>
    {state.error && <p role="alert">{state.error}</p>}
    {!data && !state.error && <p role="status">正在读取自动研究规则…</p>}
    <button type="button" onClick={state.refresh} disabled={state.loading || pending}>刷新规则与记录</button>
    {notice && <p role="status">{notice}</p>}
    {failure && <p role="alert">{failure}</p>}
    {data && <>
      <h3>策略规则</h3>
      {data.rules.length > 0 ? <ul className="monitor-runs">{data.rules.map(rule => <li key={rule.ruleId}>
        <div><strong>{rule.strategy} · {rule.enabled ? "已启用" : "已停用"}</strong>
          <small>触发框架　{instanceNames(rule.triggerInstanceIds, data.instances)}</small>
          {Object.entries(rule.triggerConditions ?? {}).map(([id, cond]) => <small key={id}>
            {instanceNames([id],data.instances)}　{cond.kinds.map(k => signalLabels[k] ?? k).join("、")} · {cond.operations.map(op => signalLabels[op]).join("、")}
          </small>)}
          <small>研究框架　{instanceNames(rule.researchInstanceIds, data.instances)}</small>
          <small>冷却 {rule.cooldownMinutes} 分钟 · 每日最多 {rule.dailyBudget} 轮 · 报告邮件{rule.notify ? "开启" : "关闭"}</small>
          {rule.enabledSince && rule.enabled && <small>生效时间　{momentText(rule.enabledSince)}</small>}
          <small>上次检查　{rule.checkedAt ? momentText(rule.checkedAt) : "待首次检查"}</small>
          {rule.lastError && <span role="alert">{rule.lastError}</span>}
        </div>
        <span className="monitor-links">
          <button type="button" disabled={pending || !!state.error} onClick={() => edit(rule)}>编辑</button>
          <button type="button" disabled={pending || !!state.error} onClick={() => void mutate(rule)}>
            {rule.enabled ? "停用规则" : "启用规则"}
          </button>
        </span>
      </li>)}</ul> : <p className="muted">该账户尚未为这只股票配置策略规则。</p>}
      {!enabled.length && <p>请先在上方「配置此股研究框架」添加并启用实例，然后刷新规则。</p>}
      {enabled.length>0 && !triggers.length && <p>当前启用的框架仅提供研究观察。新增自动规则需先启用支持结构事件的实例。</p>}
      {!showForm && <button type="button" disabled={pending || !triggers.length || !!state.error} onClick={() => edit()}>新增策略规则</button>}
      {showForm && <form className="automatic-form" onSubmit={submit}>
        <label>策略名称 <input autoFocus value={form.strategy} readOnly={editing !== null} maxLength={80} required
          onChange={e => setForm({...form, strategy:e.target.value})} /></label>
        {duplicate && <p role="status">该策略已有规则，可在上方点击「编辑」。</p>}
        <div className="automatic-scopes">
          <Scope label="触发范围（任一实例确认信号）" instances={triggers} ids={form.triggerInstanceIds}
            onChange={triggerInstanceIds => setForm({...form, triggerInstanceIds})}/>
          <Scope label="研究范围（本轮读取的实例）" instances={enabled} ids={form.researchInstanceIds}
            onChange={researchInstanceIds => setForm({...form, researchInstanceIds})}/>
        </div>
        <TriggerConditions ids={form.triggerInstanceIds} instances={triggers} values={form.triggerConditions}
          onChange={triggerConditions => setForm({...form,triggerConditions})}/>
        <div className="automatic-options">
          <label>冷却分钟数 <input required type="number" min="0" max="1440" step="1"
            value={Number.isFinite(form.cooldownMinutes) ? form.cooldownMinutes : ""}
            onChange={e => setForm({...form,cooldownMinutes:e.target.valueAsNumber})}/></label>
          <label>每日研究上限 <input required type="number" min="1" max="100" step="1"
            value={Number.isFinite(form.dailyBudget) ? form.dailyBudget : ""}
            onChange={e => setForm({...form,dailyBudget:e.target.valueAsNumber})}/></label>
        </div>
        <label><input type="checkbox" checked={form.notify} onChange={e => setForm({...form,notify:e.target.checked})}/>研究报告生成后发送邮件</label>
        <div className="monitor-links">
          <button type="submit" className="primary" disabled={pending || !!state.error || duplicate || !form.strategy.trim() ||
            !eligible(form.triggerInstanceIds,triggers) || !eligible(form.researchInstanceIds,enabled)}>保存规则</button>
          <button type="button" disabled={pending} onClick={() => setShowForm(false)}>取消编辑</button>
        </div>
      </form>}
      {(form.notify && showForm || data.rules.some(rule => rule.enabled && rule.notify)) &&
        data.notificationConfiguration && data.notificationConfiguration !== "ready" &&
        <p role="status">{data.notificationConfiguration === "disabled" ? "服务端邮件投递已关闭。" : "服务端邮件配置待补全。"}</p>}
      <h3>触发与执行记录</h3>
      <SignalHistory events={data.events} rules={data.rules}/>
    </>}
  </>;
}

export function AutomaticResearch({ symbol, initialMode = "tushare" }: {symbol: string; initialMode?: AccountMode}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<AccountMode>(initialMode);
  return <details className="paper monitor-panel automatic-research" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>自动研究规则与触发记录</summary>
    {open && <>
      <p>规则启用后，每个新触发创建独立研究会话。同一信号重复投递时复用原研究记录。</p>
      <label>研究账户 <select value={mode} onChange={e => setMode(e.target.value as AccountMode)}>
        <option value="tushare">正式账户</option><option value="offline">离线演练</option>
      </select></label>{" "}
      <RulePanel key={symbol + mode} symbol={symbol} mode={mode}/>
    </>}
  </details>;
}

import { ControlOutlined, DatabaseOutlined, SettingOutlined } from "@ant-design/icons";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  type ConsoleSettings,
  type Depth,
  depthNames,
  depthSteps,
  type Preferences,
  type ResearchConfigSnapshot,
} from "./research-config";
import { modeText, type ResearchInput, request } from "./task-data";
import "./research-settings.css";

export function useConsoleResource<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const active = useRef<AbortController>(undefined);
  const retry = useCallback(() => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setError("");
    request<T>(path, { signal: controller.signal, cache: "no-store" })
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((err: Error) => {
        if (!controller.signal.aborted) setError(err.message);
      });
  }, [path]);
  useEffect(() => {
    retry();
    return () => active.current?.abort();
  }, [retry]);
  return { data, error, retry };
}

export function useConsoleSettings() {
  const { data: settings, error, retry } = useConsoleResource<ConsoleSettings>("/api/settings");
  return { settings, error, retry };
}

function ModelOptions({
  settings,
  value,
  inherited,
}: {
  settings: ConsoleSettings;
  value?: string | null;
  inherited?: boolean;
}) {
  const fallback = (inherited && settings.defaults.defaultModel) || settings.serverModel || "尚未配置";
  return (
    <>
      <option value="">
        {inherited ? "工作台默认" : "跟随服务端"}（{fallback}）
      </option>
      {value && !settings.profiles.includes(value) && (
        <option disabled value={value}>
          {value}（已不可用）
        </option>
      )}
      {settings.profiles.map((profile) => (
        <option key={profile} value={profile}>
          {profile}
        </option>
      ))}
    </>
  );
}

function DepthOptions({ settings, maximum }: { settings: ConsoleSettings; maximum?: number | null }) {
  return (
    <>
      {(Object.keys(depthNames) as Depth[]).map((depth) => (
        <option key={depth} value={depth}>
          {depthNames[depth]}（最多 {depthSteps(settings, depth, maximum)} 步）
        </option>
      ))}
    </>
  );
}

export function ResearchParameters({
  settings,
  input,
  change,
}: {
  settings: ConsoleSettings;
  input: ResearchInput;
  change: (input: ResearchInput) => void;
}) {
  return (
    <fieldset className="model-options">
      <legend>本次研究参数</legend>
      <div className="form-pair">
        <label>
          研究模型
          <select
            value={input.modelProfile ?? ""}
            onChange={(e) => change({ ...input, modelProfile: e.target.value || undefined })}
          >
            <ModelOptions settings={settings} value={input.modelProfile} inherited />
          </select>
        </label>
        <label>
          研究深度
          <select
            value={input.depth ?? ""}
            onChange={(e) => change({ ...input, depth: (e.target.value || undefined) as Depth | undefined })}
          >
            <option value="">工作台默认（{depthNames[settings.defaults.defaultDepth]}）</option>
            <DepthOptions settings={settings} />
          </select>
        </label>
      </div>
    </fieldset>
  );
}

export function TaskConfigSummary({ config }: { config?: ResearchConfigSnapshot | null }) {
  return (
    <details className="task-config">
      <summary>提交时的研究配置</summary>
      {config ? (
        <dl className="fact-list">
          <div>
            <dt>工作流版本</dt>
            <dd>
              {config.workflow
                ? `${config.workflow.label} · v${config.workflow.version}`
                : "此任务未记录工作流版本"}
            </dd>
          </div>
          <div>
            <dt>模型</dt>
            <dd>{config.modelProfile}</dd>
          </div>
          <div>
            <dt>数据来源</dt>
            <dd>{modeText(config.source)}</dd>
          </div>
          <div>
            <dt>研究深度</dt>
            <dd>
              {config.depth === "offline" ? "离线样本" : depthNames[config.depth]} · 最多{" "}
              {config.limits.question.steps} 步
            </dd>
          </div>
          {config.limits.question.tokens !== undefined && (
            <div>
              <dt>用量上限</dt>
              <dd>{config.limits.question.tokens.toLocaleString()} tokens</dd>
            </div>
          )}
          {config.limits.question.timeMs !== undefined && (
            <div>
              <dt>时长上限</dt>
              <dd>{config.limits.question.timeMs / 1000} 秒</dd>
            </div>
          )}
          <div>
            <dt>研究引擎</dt>
            <dd>
              v{config.engineVersion} · {config.timezone}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="muted">此历史任务没有保存研究配置快照。</p>
      )}
    </details>
  );
}

function PreferencesForm({ initial }: { initial: ConsoleSettings }) {
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState<Preferences>(initial.defaults);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  function edit(patch: Partial<Preferences>) {
    setDraft({ ...draft, ...patch });
    setMessage("");
    setError("");
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const data = await request<ConsoleSettings>("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      setSettings(data);
      setDraft(data.defaults);
      setMessage("已保存，新任务将使用这些默认值。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="author-grid">
      <section className="paper form-paper">
        <header className="block-head">
          <span className="tile-icon">
            <ControlOutlined />
          </span>
          <h2>新任务默认值</h2>
        </header>
        <form className="research-form settings-form" onSubmit={save}>
          <label htmlFor="default-source">默认行情来源</label>
          <select
            id="default-source"
            value={draft.defaultMode}
            onChange={(e) => edit({ defaultMode: e.target.value as Preferences["defaultMode"] })}
          >
            <option value="offline">离线合成样本</option>
            <option value="tushare">Tushare Pro</option>
          </select>
          <fieldset>
            <legend>Tushare 在线研究</legend>
            <label htmlFor="default-model">供应商与模型</label>
            <select
              id="default-model"
              value={draft.defaultModel ?? ""}
              onChange={(e) => edit({ defaultModel: e.target.value || null })}
            >
              <ModelOptions settings={settings} value={draft.defaultModel} />
            </select>
            <label htmlFor="default-depth">默认研究深度</label>
            <select
              id="default-depth"
              value={draft.defaultDepth}
              onChange={(e) => edit({ defaultDepth: e.target.value as Depth })}
            >
              <DepthOptions settings={settings} maximum={draft.maxSteps} />
            </select>
            <label htmlFor="step-budget">主 Agent 步数上限（选填）</label>
            <input
              id="step-budget"
              type="number"
              min={1}
              max={10000}
              step={1}
              placeholder={String(settings.serverMaxSteps)}
              value={draft.maxSteps ?? ""}
              onChange={(e) => edit({ maxSteps: e.target.value === "" ? null : Number(e.target.value) })}
            />
            <p className="muted">
              服务端上限为 {settings.serverMaxSteps} 步。每次任务按所选深度和上限中的较小值执行。
            </p>
          </fieldset>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "保存中…" : "保存默认值"}
          </button>
          {message && <p role="status">{message}</p>}
          {error && (
            <p role="alert" className="error-note">
              {error}
            </p>
          )}
        </form>
      </section>
      <aside className="author-note paper">
        <span className="tile-icon">
          <DatabaseOutlined />
        </span>
        <h2>服务端连接</h2>
        <dl className="fact-list">
          <div>
            <dt>行情接口</dt>
            <dd>Tushare Pro</dd>
          </div>
          <div>
            <dt>Tushare 凭据</dt>
            <dd>{settings.tushareConfigured ? "已配置" : "待配置"}</dd>
          </div>
          <div>
            <dt>可选模型</dt>
            <dd>{settings.profiles.length} 个</dd>
          </div>
          <div>
            <dt>引擎版本</dt>
            <dd>v{settings.engineVersion}</dd>
          </div>
        </dl>
        <p>
          模型和行情凭据由服务端管理。兼容服务的额外模型可通过 <code>RESEARCH_MODEL_PROFILES</code> 登记。
        </p>
      </aside>
    </div>
  );
}

export function SettingsPage() {
  const { settings, error, retry } = useConsoleSettings();
  return (
    <>
      <header className="page-title">
        <span className="tile-icon">
          <SettingOutlined />
        </span>
        <h1>研究设置</h1>
      </header>
      {error ? (
        <p role="alert" className="error-note">
          {error}{" "}
          <button type="button" onClick={retry}>
            重试
          </button>
        </p>
      ) : settings ? (
        <PreferencesForm initial={settings} />
      ) : (
        <p role="status">正在读取设置…</p>
      )}
    </>
  );
}

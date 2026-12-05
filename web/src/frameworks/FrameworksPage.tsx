import { ArrowRightOutlined, BranchesOutlined } from "@ant-design/icons";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { FrameworkView } from "./FrameworkView";
import { type Framework, frameworkHref } from "./framework-route";
import "../market-monitor.css";
import "./frameworks.css";

const operationNames: Record<string, string> = {
  getSnapshot: "观察日快照",
  getEvents: "结构事件",
  getCapabilities: "能力声明",
  replay: "历史回放",
  initialize: "历史初始化",
  update: "增量更新",
  getSkills: "可用 Skill",
  getTools: "可用工具",
  audit: "规则校勘",
};
const periodNames: Record<string, string> = { daily: "日线", "1d": "日线", day: "日线", "1m": "1 分钟" };

export function FrameworkFacts({ framework }: { framework: Framework }) {
  return (
    <dl className="framework-facts">
      <div>
        <dt>采样周期</dt>
        <dd>{framework.samplingPeriods.map((x) => periodNames[x] ?? x).join("、") || "未声明"}</dd>
      </div>
      <div>
        <dt>可用能力</dt>
        <dd>{framework.operations.map((x) => operationNames[x] ?? x).join("、") || "未声明"}</dd>
      </div>
      <div>
        <dt>Skill</dt>
        <dd>{framework.skills.join("、") || "暂无"}</dd>
      </div>
      <div>
        <dt>工具</dt>
        <dd>{framework.tools.join("、") || "暂无"}</dd>
      </div>
    </dl>
  );
}

export default function FrameworksPage({ hash }: { hash: string }) {
  const params = new URLSearchParams(hash.slice(1));
  const frameworkId = params.get("framework");
  const symbol = params.get("symbol") ?? "";
  const { data, error, refresh } = useMonitorSnapshot<{ frameworks: Framework[] }>(
    "/api/research/frameworks",
    false,
  );
  const selected = data?.frameworks.find((item) => item.id === frameworkId);
  return (
    <div className="monitor-page">
      <header className="page-title">
        <span className="tile-icon">
          <BranchesOutlined aria-hidden="true" />
        </span>
        <h1>研究框架</h1>
      </header>
      {frameworkId && (
        <a className="text-action" href={frameworkHref({ symbol })}>
          返回框架目录
        </a>
      )}
      {error && (
        <p className="error-note" role="alert">
          {error}{" "}
          <button type="button" onClick={refresh}>
            重新读取
          </button>
        </p>
      )}
      {!data && !error && <p role="status">正在读取框架目录…</p>}
      {data && !frameworkId && (
        <section className="paper monitor-panel">
          <h2>已注册框架{symbol && ` · ${symbol}`}</h2>
          {data.frameworks.length === 0 ? (
            <p>暂无已注册的研究框架。</p>
          ) : (
            <ul className="monitor-runs">
              {data.frameworks.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>{item.description}</small>
                  </div>
                  <a className="plain-button" href={frameworkHref({ framework: item.id, symbol })}>
                    查看{item.name} <ArrowRightOutlined aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {data && frameworkId && !selected && <p role="alert">此研究框架未注册。</p>}
      {selected && (
        <>
          <section className="paper monitor-panel">
            <h2>{selected.name}</h2>
            <p>{selected.description}</p>
            <FrameworkFacts framework={selected} />
          </section>
          <FrameworkView
            framework={selected}
            symbol={symbol}
            state={params.get("state") ?? ""}
            asOf={params.get("asOf") ?? ""}
          />
        </>
      )}
    </div>
  );
}

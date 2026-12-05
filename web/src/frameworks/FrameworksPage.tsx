import { ArrowRightOutlined, BranchesOutlined } from "@ant-design/icons";
import { lazy, Suspense } from "react";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { FrameworkView } from "./FrameworkView";
import { type Framework, frameworkHref } from "./framework-route";
import "../market-monitor.css";
import "./frameworks.css";
import { MaterialsDesk } from "./materials/MaterialsDesk";
import { MaterialProposals } from "./materials/MaterialProposals";
import { materialsHref } from "./materials/materials-data";
const ArchiveBacktests = lazy(() => import("./ArchiveBacktests"));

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
const periodNames: Record<string, string> = { daily: "日线", "1d": "日线", day: "日线", "1m": "1 分钟", disclosure: "披露驱动" };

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
  const section = params.get("section");
  const catalog = section !== "materials" && section !== "proposals" && section !== "backtests";
  const { data, error, refresh } = useMonitorSnapshot<{ frameworks: Framework[] }>(
    catalog ? "/api/research/frameworks" : null,
    false,
  );
  const selected = data?.frameworks.find((item) => item.id === frameworkId);
  return (
    <div className="monitor-page">
      <header className="page-title">
        <span className="tile-icon">
          <BranchesOutlined aria-hidden="true" />
        </span>
        <h1>研究框架与资料</h1>
      </header>
      <nav className="materials-tabs" aria-label="研究框架与资料">
        <a href={frameworkHref({ symbol })} aria-current={catalog ? "page" : undefined}>
          已注册框架
        </a>
        <a
          href="#view=frameworks&section=backtests"
          aria-current={section === "backtests" ? "page" : undefined}
        >
          历史检验
        </a>
        <a href={materialsHref()} aria-current={section === "materials" ? "page" : undefined}>
          文字资料
        </a>
        <a
          href="#view=frameworks&section=proposals"
          aria-current={section === "proposals" ? "page" : undefined}
        >
          待确认的资料修改
        </a>
      </nav>
      {section === "backtests" && (
        <Suspense fallback={<p role="status">正在加载历史检验…</p>}>
          <ArchiveBacktests />
        </Suspense>
      )}
      {section === "materials" && <MaterialsDesk selected={params.get("material") ?? ""} />}
      {section === "proposals" && <MaterialProposals />}
      {catalog && (
        <>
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
        </>
      )}
    </div>
  );
}

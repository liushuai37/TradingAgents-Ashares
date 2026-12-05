import {
  ApartmentOutlined,
  ArrowRightOutlined,
  BranchesOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  DatabaseOutlined,
  DownOutlined,
  FileTextOutlined,
  NodeIndexOutlined,
  RobotOutlined,
} from "@ant-design/icons";
import { useMemo } from "react";
import type { EventEnvelope } from "../../src/contracts/events";
import { type FlowNode, researchFlow, type TaskStatus } from "./flow-model";
import { activeTask } from "./task-data";
import "./flow.css";

const states = {
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  capped: "达到限制",
  interrupted: "已中断",
  unconfirmed: "未记录结束",
};
const toolTitles: Record<string, string> = {
  ashare_comparison: "个股、行业与市场对比",
  ashare_market: "市场广度与行业轮动",
  audit_price_series: "核验行情证据",
  mcp_price_method: "读取复核方法（MCP）",
  price_history: "行情日线",
  quote: "收盘报价",
  read_frozen_dragon_disclosures: "读取本轮冻结的龙虎榜与席位原文",
  read_frozen_sector_rotation: "读取本轮冻结的行业行情与相对收益",
  run_agent: "委派研究",
};
const shanghai = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function duration(ms: number) {
  return ms < 1000 ? `${ms} 毫秒` : `${Number((ms / 1000).toFixed(1))} 秒`;
}

function nodeTitle(node: FlowNode) {
  return node.kind === "agent" ? node.title : (toolTitles[node.name] ?? node.name);
}

function NodeTiming({ intervals }: { intervals: ReturnType<typeof researchFlow>["intervals"] }) {
  if (intervals.length < 2) return null;
  const origin = Math.min(...intervals.map((span) => span.start));
  const span = Math.max(...intervals.map((row) => row.end)) - origin;
  if (!span) return null;
  return (
    <details className="rf-records">
      <summary>
        <span>节点耗时</span>
        <DownOutlined aria-hidden="true" />
      </summary>
      <figure className="rf-timing">
        <figcaption>已结束节点的起止时间，共用时间轴</figcaption>
        {intervals.map(({ node, start, end }) => {
          const elapsed = end - start;
          const offset = start - origin;
          return (
            <div className="rf-clock-row" key={node.seq}>
              <span>{nodeTitle(node)}</span>
              <span
                className="rf-clock-track"
                role="img"
                aria-label={`距首个节点 ${duration(offset)}开始，耗时 ${duration(elapsed)}`}
              >
                <i
                  data-kind={node.kind}
                  style={{ left: `${(offset / span) * 100}%`, width: `${(elapsed / span) * 100}%` }}
                />
              </span>
              <span className="rf-clock-time">{duration(elapsed)}</span>
            </div>
          );
        })}
      </figure>
    </details>
  );
}

type BranchProps = {
  nodes: FlowNode[];
  citations: Map<string, number>;
  status: TaskStatus;
  onEvidence: (id: string) => void;
};

function Branch({ nodes, citations, status, onEvidence }: BranchProps) {
  return (
    <ol className="rf-tree">
      {nodes.map((node) => {
        const isAgent = node.kind === "agent";
        const result = isAgent ? undefined : node.result;
        const evidence = result?.evidence;
        const number = evidence ? citations.get(evidence) : undefined;
        const state =
          node.status === "running" && !activeTask(status)
            ? status !== "succeeded"
              ? "interrupted"
              : "unconfirmed"
            : node.status;
        const elapsed = node.ended ? Date.parse(node.ended) - Date.parse(node.started) : undefined;
        const title = nodeTitle(node);
        const Icon = isAgent
          ? RobotOutlined
          : node.name === "run_agent"
            ? BranchesOutlined
            : result?.source || node.name === "price_history" || node.name === "quote"
              ? DatabaseOutlined
              : CodeOutlined;
        return (
          <li
            key={node.seq}
            data-run={isAgent ? node.run : undefined}
            data-parent={isAgent ? node.parent : undefined}
          >
            <div className="rf-card">
              <span className={`rf-node-icon ${isAgent ? "rf-icon-agent" : ""}`} aria-hidden="true">
                <Icon />
              </span>
              <div className="rf-node-content">
                <div className="rf-title-line">
                  <strong>{title}</strong>
                  <span className={`rf-state rf-state-${state}`}>{states[state]}</span>
                </div>
                <div className="rf-meta">
                  {isAgent ? (
                    <>
                      <code>{node.model}</code>
                      <span>{node.steps} 个模型步骤</span>
                    </>
                  ) : (
                    <>
                      <code>{node.name}</code>
                      {node.label && <span>{node.label}</span>}
                    </>
                  )}
                  {elapsed !== undefined && elapsed >= 0 && <span>{duration(elapsed)}</span>}
                </div>
                {result?.summary && <p className="rf-summary">{result.summary}</p>}
                {node.detail && <p className="rf-error">{node.detail}</p>}
                {(result?.source || result?.asOf || evidence) && (
                  <div className="rf-provenance">
                    {result?.source && <span>{result.source}</span>}
                    {result?.asOf && <time dateTime={result.asOf}>截至 {result.asOf}</time>}
                    {evidence && (
                      <button type="button" onClick={() => onEvidence(evidence)}>
                        查看证据 {evidence}
                        <ArrowRightOutlined aria-hidden="true" />
                      </button>
                    )}
                    {number !== undefined && <span className="rf-cited">报告引用 [{number}]</span>}
                  </div>
                )}
              </div>
            </div>
            {node.children.length > 0 && (
              <Branch nodes={node.children} citations={citations} status={status} onEvidence={onEvidence} />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function ResearchFlow({
  events,
  status,
  onEvidence,
}: {
  events: EventEnvelope[];
  status: TaskStatus;
  onEvidence: (id: string) => void;
}) {
  const flow = useMemo(() => researchFlow(events), [events]);
  return (
    <section className="research-flow" aria-label="Agent 执行路径">
      <div className="rf-heading">
        <h2>
          <ApartmentOutlined aria-hidden="true" /> Agent 执行路径
        </h2>
        {flow.answer && (
          <span className="rf-time">
            <ClockCircleOutlined aria-hidden="true" />
            {duration(flow.answer.durationMs)}
          </span>
        )}
      </div>
      {flow.roots.length > 0 ? (
        <>
          <div className="rf-overview">
            <span>
              <RobotOutlined aria-hidden="true" />
              {flow.agentCount} 个 Agent
            </span>
            <span>
              <NodeIndexOutlined aria-hidden="true" />
              {flow.callCount} 次工具调用
            </span>
          </div>
          <Branch nodes={flow.roots} citations={flow.citations} status={status} onEvidence={onEvidence} />
        </>
      ) : (
        <p className="rf-empty">
          {activeTask(status) ? "等待研究事件…" : "本次任务没有可展示的 Agent 执行记录。"}
        </p>
      )}
      {flow.answer && (
        <div className="rf-output">
          <FileTextOutlined aria-hidden="true" />
          <strong>研究输出</strong>
          <span>{flow.citations.size} 条报告引用</span>
          <CheckOutlined aria-hidden="true" />
        </div>
      )}
      {flow.stopReason && <p className="rf-error">{flow.stopReason}</p>}
      <NodeTiming intervals={flow.intervals} />
      {flow.milestones.length > 0 && (
        <details className="rf-records">
          <summary>
            <span>
              执行记录 <small>{flow.milestones.length}</small>
            </span>
            <DownOutlined aria-hidden="true" />
          </summary>
          <ol aria-label="公开执行事件">
            {flow.milestones.map((row) => (
              <li key={row.seq}>
                <time dateTime={row.ts} title="上海时间">
                  {shanghai.format(new Date(row.ts))}
                </time>
                <div>
                  <strong>{row.title}</strong>
                  <code>{row.type}</code>
                  {row.detail && <p>{row.detail}</p>}
                </div>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

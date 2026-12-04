import { useMemo } from "react";
import type { EventEnvelope } from "../../src/contracts/events";
import type { ExtensionSnapshot } from "../../src/web/evidence";
import { researchFlow, type ToolNode } from "./flow-model";
import { activeTask, type TaskStatus } from "./task-data";
import type { Workflow } from "./workflow-data";
import "./workflows.css";
import { SpecialistEvidence } from "./SpecialistEvidence";

function callStatus(call: ToolNode, status: TaskStatus) {
  if (call.status === "failed") return "调用失败";
  if (call.status === "completed") return "已返回";
  return activeTask(status) ? "调用中" : "未记录结束";
}

export function WorkflowProgress({
  workflow,
  events,
  status,
  onEvidence,
}: {
  workflow: Workflow;
  events: EventEnvelope[];
  status: TaskStatus;
  onEvidence: (id: string) => void;
}) {
  const { tools } = useMemo(() => researchFlow(events), [events]);
  return (
    <section className="paper workflow-run">
      <div className="workflow-title">
        <h2>{workflow.label}</h2>
        <span>版本 {workflow.version}</span>
      </div>
      <ol className="workflow-nodes">
        {workflow.nodes.map((node) => {
          const calls = node.tool ? tools.filter((call) => call.name === node.tool) : [];
          return (
            <li key={node.id}>
              <span>{node.label}</span>
              {node.tool && !calls.length && <small>尚无调用记录</small>}
              {calls.map((call) => {
                const evidence = call.result?.evidence;
                return (
                  <small key={call.seq}>
                    {callStatus(call, status)}{" "}
                    {evidence && (
                      <button
                        type="button"
                        className="workflow-evidence"
                        onClick={() => onEvidence(evidence)}
                      >
                        {evidence}
                      </button>
                    )}
                  </small>
                );
              })}
              {node.id === "report" && (
                <small>
                  {status === "succeeded" ? "已生成" : activeTask(status) ? "等待报告" : "未生成"}
                </small>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function ExtensionEvidence({
  item,
  onEvidence,
}: {
  item: ExtensionSnapshot;
  onEvidence?: (id: string) => void;
}) {
  return (
    <section className="extension-evidence">
      <p>{item.summary}</p>
      <SpecialistEvidence item={item} onEvidence={onEvidence} />
      {item.subject && <p>研究对象 · {item.subject}</p>}
      {item.inputs.length > 0 && (
        <div className="evidence-inputs">
          <b>输入证据</b>
          {item.inputs.map((id) =>
            onEvidence ? (
              <button key={id} type="button" className="workflow-evidence" onClick={() => onEvidence(id)}>
                {id}
              </button>
            ) : (
              <code key={id}>{id}</code>
            ),
          )}
        </div>
      )}
      <details>
        <summary>查看工具返回的原始字段</summary>
        <pre>{JSON.stringify(item.payload, null, 2)}</pre>
      </details>
    </section>
  );
}

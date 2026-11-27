import { ApartmentOutlined, ArrowRightOutlined } from "@ant-design/icons";
import { useState } from "react";
import { useWorkflows, WorkflowExtensions } from "./WorkflowExtensions";
import type { Workflow, WorkflowCatalog } from "./workflow-data";
import "./workflows.css";

function WorkflowDescription({
  workflow,
  catalog,
  onStart,
}: {
  workflow: Workflow;
  catalog: WorkflowCatalog;
  onStart: () => void;
}) {
  return (
    <section className="paper workflow-sheet" aria-label={workflow.label}>
      <header className="workflow-title">
        <h2>{workflow.label}</h2>
        <span>版本 {workflow.version}</span>
      </header>
      <p>{workflow.description}</p>
      <dl className="workflow-constraints">
        <div>
          <dt>适用范围</dt>
          <dd>{workflow.scope === "stock" ? "个股" : "个股、A 股市场"}</dd>
        </div>
        <div>
          <dt>证据快照</dt>
          <dd>{workflow.supportsAttachments ? "可带入已有快照" : "按研究截止日取数"}</dd>
        </div>
        <div>
          <dt>运行步数</dt>
          <dd>至少 {workflow.minSteps} 步</dd>
        </div>
      </dl>
      <h3>研究步骤</h3>
      <ol className="workflow-nodes">
        {workflow.nodes.map((node) => (
          <li key={node.id}>{node.label}</li>
        ))}
      </ol>
      <button type="button" className="primary" onClick={onStart}>
        使用此流程发起研究 <ArrowRightOutlined aria-hidden="true" />
      </button>
      <WorkflowExtensions catalog={catalog} workflow={workflow} />
    </section>
  );
}
export function WorkflowsPage({ onWorkflow }: { onWorkflow: (id: string) => void }) {
  const { data, error, retry } = useWorkflows();
  const [chosen, setChosen] = useState("");
  const selected = data?.workflows.find((f) => f.id === chosen) ?? data?.workflows[0];
  return (
    <div className="workflow-page">
      <header className="page-title">
        <span className="tile-icon">
          <ApartmentOutlined aria-hidden="true" />
        </span>
        <h1>研究工作流</h1>
      </header>
      {error && (
        <p role="alert" className="error-note">
          {error}{" "}
          <button type="button" onClick={retry}>
            重新读取
          </button>
        </p>
      )}
      {!error && !data && <p role="status">正在读取工作流目录…</p>}
      {data && selected && (
        <div className="workflow-layout">
          <nav className="paper workflow-choices" aria-label="选择工作流">
            {data.workflows.map((flow) => (
              <button
                type="button"
                key={flow.id}
                aria-current={selected.id === flow.id ? "true" : undefined}
                onClick={() => setChosen(flow.id)}
              >
                <b>{flow.label}</b>
                <small>
                  {flow.scope === "stock" ? "个股" : "个股与市场"} · v{flow.version}
                </small>
              </button>
            ))}
          </nav>
          <WorkflowDescription workflow={selected} catalog={data} onStart={() => onWorkflow(selected.id)} />
        </div>
      )}
      {data && !selected && <p>服务端未注册研究工作流。</p>}
    </div>
  );
}

import { useConsoleResource } from "./ResearchSettings";
import type { Workflow, WorkflowCatalog } from "./workflow-data";
import "./workflows.css";

export function useWorkflows() {
  return useConsoleResource<WorkflowCatalog>("/api/research/workflows");
}
type Entry = { id: string; label: string; description: string; kind?: string; version?: string };
function Extensions({ title, rows }: { title: string; rows: Entry[] }) {
  if (!rows.length) return null;
  return (
    <section className="workflow-extensions">
      <h3>{title}</h3>
      <dl>
        {rows.map((item) => (
          <div key={item.id}>
            <dt>
              {item.label}
              {item.kind === "mcp" && <span> MCP</span>}
              {item.version && <small> v{item.version}</small>}
            </dt>
            <dd>
              {item.description}
              <code>{item.id}</code>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
export function WorkflowExtensions({ workflow, catalog }: { workflow: Workflow; catalog: WorkflowCatalog }) {
  return (
    <details className="workflow-dependencies">
      <summary>查看角色、工具与扩展</summary>
      <Extensions title="数据供应商" rows={catalog.vendors} />
      {(
        [
          ["roles", "研究角色"],
          ["skills", "研究方法（Skill）"],
          ["tools", "可用研究工具"],
          ["hooks", "运行规则（Hook）"],
        ] as const
      ).map(([group, title]) => (
        <Extensions
          key={group}
          title={title}
          rows={catalog[group].filter((item) => workflow[group].includes(item.id))}
        />
      ))}
    </details>
  );
}

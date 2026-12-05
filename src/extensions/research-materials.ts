import { createHash } from "node:crypto";
import catalog from "./research-materials.json" with { type: "json" };
import type { ResearchInput } from "../web/research.js";

export type FrozenMaterial = { id: string; version: string; text: string };
export type RunMaterials = { prompt: string; toolNotes: ReadonlyMap<string, string> };
type Definition = {
  id: string;
  kind: string;
  label: string;
  workflows: string[];
  modes?: string[];
  usage?: string;
  frameworks?: string[];
  toolName?: string;
};
const definitions: readonly Definition[] = catalog.materials;

/** Resolve inert text against the installed workflow. Document names never grant tools. */
export function resolveRunMaterials(input: ResearchInput): RunMaterials | undefined {
  if (input.materials === undefined) return undefined;
  const workflow = input.workflowId ?? "general";
  const automatic = Boolean(input.automaticEventId);
  const attached = Boolean(input.frameworkSnapshots?.length);
  const frameworks = new Set(input.frameworkSnapshots?.map((row) => row.frameworkId));
  if (input.automaticTrigger) {
    for (const item of input.automaticTrigger.frameworks) frameworks.add(item.frameworkId);
    // The triggering instance may be outside the selected research list. Old signals predate the source field.
    const trigger = input.automaticTrigger;
    const source = trigger.signal.sourceRef.frameworkId ?? trigger.frameworks.find((f) => f.triggered)?.frameworkId;
    frameworks.add(source ?? "chanlun");
  }
  const rows = new Map(input.materials.map((row) => [row.id, row]));
  // Before the strict instance received its own reference, the supervisor froze
  // the specialist skill in these runs. Their bindings are immutable on retry.
  const instanceReference = "reference.chanlun.frozen-observation";
  const specialistSkill = "skill.chan-theory";
  const legacyChanInstance = frameworks.has("chanlun") && rows.has(specialistSkill) && !rows.has(instanceReference);
  const expected = definitions.filter((m) => {
    if (legacyChanInstance && m.id === instanceReference) return false;
    if (legacyChanInstance && m.id === specialistSkill) return true;
    if (m.modes && !m.modes.includes(input.mode)) return false;
    if (m.usage === "automatic") return automatic;
    if (m.usage === "frameworks") return attached;
    if (m.usage === "cockpit") return Boolean(input.cockpitSnapshotId);
    return (
      (!automatic && m.workflows.includes(workflow)) ||
      Boolean(m.frameworks?.some((id) => frameworks.has(id)))
    );
  });
  if (rows.size !== input.materials.length || expected.length !== rows.size)
    throw new Error("研究资料清单与本轮工作流不符。");
  const sections: string[] = [];
  const toolNotes = new Map<string, string>();
  for (const definition of expected) {
    const row = rows.get(definition.id);
    if (
      !row ||
      typeof row.text !== "string" ||
      !row.text.trim() ||
      createHash("sha256").update(row.text, "utf8").digest("hex") !== row.version
    )
      throw new Error(`冻结研究资料缺失或摘要不符：${definition.id}`);
    if (definition.kind === "tool" && definition.toolName) toolNotes.set(definition.toolName, row.text);
    else sections.push(`${definition.label}\n${row.text}`);
  }
  return { prompt: sections.join("\n\n"), toolNotes };
}

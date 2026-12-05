import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentFile } from "../agents/agent-file.js";
import { parseAgentFile } from "../agents/agent-file.js";
import { withSkills } from "../agents/catalog.js";
import { listSkillFiles, readSkillFiles } from "../agents/skill-dir.js";
import { parseSkill } from "../agents/skill-file.js";
import catalog from "./catalog.json" with { type: "json" };
import type { Workflow } from "./registry.js";
import type { RunMaterials } from "./research-materials.js";

const installedRoot = fileURLToPath(new URL("./", import.meta.url));
function checkedId(name: string) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw new Error("角色或方法标识无效。");
  return name;
}
export function loadRole(name: string, root = installedRoot) {
  const file = join(root, "agents", checkedId(name) + ".md");
  return parseAgentFile(file, readFileSync(file, "utf8"));
}

function loadMethod(id: string, version: string, root: string) {
  const dir = join(root, "methods", checkedId(id));
  const files = listSkillFiles(dir);
  const resources = readSkillFiles(dir, files);
  const path = join(dir, "SKILL.md");
  const { skill } = parseSkill(path, readFileSync(path, "utf8"), { dir: id, files, resources, strict: true });
  if (skill.metadata?.version !== version) throw new Error(`研究方法 ${id} 的版本不一致。`);
  return skill;
}

export function workflowRole(
  workflow: Workflow,
  role: AgentFile,
  source: string | RunMaterials = installedRoot,
  methods: readonly { id: string; version: string }[] = catalog.skills,
) {
  if (
    role.name !== workflow.roles[0] ||
    role.tools.join() !== workflow.tools.join() ||
    role.skills.join() !== workflow.skills.join()
  )
    throw new Error("研究角色与工作流的工具或方法不一致。");
  if (typeof source !== "string")
    return { role, system: [role.prompt, source.prompt].filter(Boolean).join("\n\n") };
  const skills = role.skills.map((id) => {
    const version = methods.find((method) => method.id === id)?.version;
    if (!version) throw new Error(`工作流未指定研究方法 ${id} 的版本。`);
    return loadMethod(id, version, source);
  });
  return {
    role,
    system: [withSkills(role, skills), ...skills.flatMap((s) => Object.values(s.resources ?? {}))].join(
      "\n\n",
    ),
  };
}

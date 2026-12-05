export const materialsApi = "/api/research/materials";
export const kinds = { skill: "Skill 正文", tool: "工具说明", reference: "参考资料" } as const;
export type Material = {
  id: string;
  owner: string;
  label: string;
  kind: keyof typeof kinds;
  version: string;
  updatedAt: string;
};
export type MaterialText = Material & { content: string };
export type RunMaterials = {
  sessionId: string;
  runId: string;
  coverage: "captured" | "unrecorded";
  materials: MaterialText[];
};
export function materialsHref(id?: string) {
  const params = new URLSearchParams({ view: "frameworks", section: "materials" });
  if (id) params.set("material", id);
  return "#" + params;
}
export function materialPath(id: string, version?: string) {
  return (
    materialsApi + "/" + encodeURIComponent(id) + (version ? "?" + new URLSearchParams({ version }) : "")
  );
}
export function moment(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
    : value;
}

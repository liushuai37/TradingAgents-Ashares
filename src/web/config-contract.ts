import type { Limits } from "../contracts/limits.js";

export type Depth = "quick" | "standard" | "deep";
type RunConfiguration = {
  workflow?: typeof import("../extensions/catalog.json")["workflows"][number];
  engineVersion: string;
  modelProfile: string;
  timezone: string;
  sourceBinding?: string;
  modelBinding?: string;
  reasoning?: string;
};
export type ResearchConfigSnapshot = RunConfiguration &
  (
    | { source: "offline"; depth: "offline"; limits: Pick<Limits, "question"> }
    | { source: "tushare"; depth: Depth; limits: Limits }
  );

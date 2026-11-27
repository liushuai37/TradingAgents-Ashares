import { z } from "zod";
import { BREADTH, breadthObservation, queryBreadth } from "./breadth.js";
import { queryRotation, ROTATION, rotationObservation } from "./rotation.js";

export const MARKET = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("breadth"), data: BREADTH }),
  z.object({ kind: z.literal("rotation"), data: ROTATION }),
]);
export type MarketStudy = z.output<typeof MARKET>;
export type MarketKind = MarketStudy["kind"];
export type MarketQuery = { mode: "offline" | "tushare"; from: string; asOf: string };

export async function queryMarket(
  kind: MarketKind,
  query: MarketQuery,
  signal?: AbortSignal,
): Promise<MarketStudy> {
  const options = signal ? { signal } : {};
  if (kind === "breadth") return { kind, data: await queryBreadth(query, options) };
  return { kind, data: await queryRotation(query, options) };
}

export function marketObservation(study: MarketStudy) {
  return study.kind === "breadth" ? breadthObservation(study.data) : rotationObservation(study.data);
}

import { useEffect, useState } from "react";
import type { Overlay, Signal } from "../../src/methods/contract";
import type { EvidenceSeries } from "./evidence-bars";
import type { Distribution } from "./distribution-data";
import { api, request, type Task } from "./task-data";

export type Replay = {
  taskId: string;
  workflowId: string;
  version: string;
  symbol: string;
  mode: string;
  asOf: string;
  startDate: string | null;
  endDate: string;
  priceSeries: EvidenceSeries[];
  signals: Signal[];
  overlays: Overlay[];
  observations: { date: string; label: string; detail: string; value: number | null; unit: string }[];
  reportAvailable: boolean;
};
type ScenarioDetails = {
  scenarioEntryDate?: string | null;
  scenarioExitDate?: string | null;
  adjustedObservedPct?: number | null;
  directionCorrect?: boolean | null;
  memberCount?: number;
  benchmarkCount?: number;
  excessPp?: number | null;
};
export type Evaluation = {
  id: string;
  taskId: string;
  verificationTaskId: string | null;
  workflowId: string;
  version: string;
  symbol: string;
  asOf: string;
  horizon: number;
  feeBps: number;
  slippageBps: number;
  summary: {
    total: number;
    matured: number;
    pending: number;
    unavailable: number;
    simulated: number;
    meanObservedPct: number | null;
    meanScenarioPct: number | null;
  };
  rows: ({
    signalId: string;
    label: string;
    confirmedAt: string;
    entryDate: string | null;
    exitDate: string | null;
    status: "pending" | "matured" | "unavailable";
    observedPct: number | null;
    scenarioPct: number | null;
    reason: string;
  } & ScenarioDetails)[];
  notes: string[];
};
export type Trade = {
  id: string;
  sessionId?: string;
  strategy?: string;
  revision?: number;
  recordedAt?: string | null;
  correctedAt?: string | null;
  correctionReason?: string | null;
  symbol: string;
  mode: string;
  date: string;
  time: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  fees: number;
  judgment: string;
  taskId: string | null;
  evidence: string | null;
  researchDate: string | null;
  researchTiming: "unlinked" | "prior" | "retrospective" | "unknown";
  researchAvailableAt: string | null;
};
type Holding = {
  symbol: string;
  quantity: number;
  cost: number;
  averageCost: number | null;
  realized: number;
  dividendCash?: number;
  unrealized: number | null;
  value: number | null;
  weightPct: number | null;
  mark: {
    price: number;
    date: string;
    taskId: string;
    evidence: string;
    staleDays: number;
    source: string;
  } | null;
};
export type Portfolio = {
  asOf: string;
  knownAt?: string;
  mode: string;
  snapshotId?: string;
  trades: Trade[];
  distributions?: Distribution[];
  voidedTrades?: Trade[];
  positions: Holding[];
  strategyPositions?: (Holding & { strategy: string; sellableQuantity: number })[];
  account?: {
    currency: string;
    openingKnown: boolean;
    cash: number | null;
    netFunding: number;
    dividendCash?: number;
    totalAssets: number | null;
    cashFlows: {
      id: string;
      date: string;
      kind: "opening" | "deposit" | "withdrawal";
      amount: string;
      note: string;
    }[];
  };
  totals: {
    dividendCash?: number;
    fees: number;
    netCashFlow: number;
    cost: number;
    realized: number;
    unrealized: number | null;
    value: number | null;
    pnl: number | null;
  };
  notes: string[];
};
export function useSnapshot<T>(path: string, revision = 0): { data?: T; error?: string } {
  const [state, setState] = useState<{ path: string; revision: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const key = { path, revision };
    request<T>(path, { signal: controller.signal, cache: "no-store" })
      .then((data) => {
        if (!controller.signal.aborted) setState({ ...key, data });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setState({ ...key, error: e.message });
      });
    return () => controller.abort();
  }, [path, revision]);
  return state?.path === path && state.revision === revision ? state : {};
}
export function useResearchChoices() {
  const [tasks, setTasks] = useState<Task[]>([]),
    [error, setError] = useState("");
  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      let offset = 0;
      while (!ctrl.signal.aborted) {
        const batch = await request<{ tasks: Task[] }>(api + "?status=succeeded&limit=200&offset=" + offset, {
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        if (offset === 0) setTasks(batch.tasks);
        else setTasks((prev) => [...prev, ...batch.tasks.filter((t) => !prev.some((p) => p.id === t.id))]);
        if (batch.tasks.length < 200) break;
        offset += 200;
      }
    })().catch((e) => {
      if (!ctrl.signal.aborted) setError(e.message);
    });
    return () => ctrl.abort();
  }, []);
  return { tasks, error };
}
export function reviewLink(page: "replay" | "portfolio", values: Record<string, string>) {
  return "#" + new URLSearchParams({ view: page, ...values }).toString();
}
export const shown = (v: number | null | undefined, suffix = "") =>
  v == null ? "—" : v.toLocaleString("zh-CN", { maximumFractionDigits: 3 }) + suffix;
export const taskLabel = (t: Task) =>
  `${t.input.symbol} · ${t.input.date} · ${t.config?.workflow?.label ?? "通用研究"} · ${t.input.question.slice(0, 40)}`;

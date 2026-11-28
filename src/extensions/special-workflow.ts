import { z } from "zod";
import type { MethodInput } from "../methods/index.js";
import { analyzeChan, analyzeDragon, METHOD_RESULT } from "../methods/index.js";
import type { EvidenceScope } from "../tools/evidence-store.js";
import { BARS } from "../tools/price-history.js";
import { defineTool, ToolRefusalError } from "../tools/tool.js";
import { DRAGON_DISCLOSURES, disclosureTool } from "./dragon-disclosures.js";
import { orderedWorkflow, type RemoteReview, type WorkflowStep } from "./ordered-workflow.js";
import { dailyHistory } from "./price-review.js";
import type { Workflow, WorkflowContext } from "./registry.js";

function upstream(scope: EvidenceScope | undefined, id: string, name: string) {
  const record = scope?.get(id);
  if (!scope || record?.tool !== name || record.run !== scope.run || record.step >= scope.step)
    throw new ToolRefusalError("请引用本次专项研究此前取得的原始证据。");
  return record.payload;
}
function prices(input: WorkflowContext["input"], ids: string[], scope?: EvidenceScope): MethodInput {
  const data = BARS.parse(upstream(scope, ids[0] ?? "", "price_history"));
  if (data.symbol !== input.symbol || data.dates.some((d) => d > input.date))
    throw new ToolRefusalError("原始日线与研究标的或截止日不符。");
  const bars = data.dates.map((date, i) => ({
    date,
    high: data.highs[i] ?? null,
    low: data.lows[i] ?? null,
    close: data.closes[i] ?? null,
  }));
  return { symbol: input.symbol, asOf: input.date, bars, priceBasis: data.price_basis, evidenceIds: ids };
}
function rulesTool(ctx: WorkflowContext, chan: boolean) {
  return defineTool({
    name: chan ? "analyze_chan" : "analyze_dragon",
    description: "按日线和披露的确认日期执行版本化专项规则，返回可核查的图层及观察。",
    kind: "compute",
    parallelSafe: true,
    input: z.object({ ids: z.array(z.string().min(1)).length(chan ? 1 : 2) }),
    output: METHOD_RESULT,
    async run({ ids }, { evidence }) {
      const bars = prices(ctx.input, ids, evidence);
      const result = chan ? analyzeChan(bars) : dragonResult(bars, evidence);
      return {
        payload: result,
        provenance: {
          source: chan ? "缠论日线规则 V1" : "龙虎榜披露规则 V1",
          subject: bars.symbol,
          as_of: bars.asOf,
        },
        summary: result.summary,
      };
    },
    render(result) {
      return [
        result.summary,
        ...result.notes,
        `观测条目 ${JSON.stringify(result.signals.slice(-5))}`,
        `结构化统计 ${JSON.stringify(result.details)}`,
      ];
    },
  });
}
function dragonResult(input: MethodInput, scope?: EvidenceScope) {
  const raw = DRAGON_DISCLOSURES.parse(upstream(scope, input.evidenceIds[1] ?? "", "dragon_disclosures"));
  if (raw.symbol !== input.symbol || raw.asOf !== input.asOf)
    throw new ToolRefusalError("披露快照与本次日线不匹配。");
  const result = analyzeDragon({
    ...input,
    disclosures: raw.disclosures,
    seats: raw.seats,
    missingSeatDays: raw.missingSeatDays,
    tradingDays: raw.tradingDays,
  });
  result.notes.push(...raw.notes);
  return result;
}

export function specialWorkflow(ctx: WorkflowContext, workflow: Workflow, remote?: RemoteReview) {
  const chan = workflow.id === "chan-theory";
  if (!chan && workflow.id !== "dragon-tiger") throw Error("未注册的专项研究规则。");
  const steps: WorkflowStep[] = [
    {
      tool: dailyHistory(ctx),
      args: () => ({ symbol: ctx.input.symbol, period: "3mo", end: ctx.input.date }),
    },
  ];
  if (!chan) steps.push({ tool: disclosureTool(ctx.input), args: () => ({}), retain: true });
  steps.push({
    tool: rulesTool(ctx, chan),
    args: (r) => ({ ids: r.map((result) => result.evidence!) }),
    retain: true,
  });
  return orderedWorkflow(
    ctx,
    workflow,
    steps,
    (results) => {
      const last = results.at(-1)?.evidence;
      const result = METHOD_RESULT.parse(last && ctx.evidence.get(last)?.payload);
      const observations = result.signals
        .slice(-3)
        .map((s) => `- ${s.label}，观察日 ${s.date}，确认日 ${s.confirmedAt}。${s.invalidation}`);
      const sources = results
        .slice(0, -1)
        .map((r) => `[${r.evidence}]`)
        .join(" ");
      return [
        `# ${workflow.label}`,
        `离线合成样本。原始数据 ${sources}。`,
        result.summary + ` [${last}]`,
        observations.join("\n"),
        ...result.notes,
      ]
        .filter(Boolean)
        .join("\n\n");
    },
    remote,
  );
}

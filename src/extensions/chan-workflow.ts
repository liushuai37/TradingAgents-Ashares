import { z } from "zod";
import { analyzeChan } from "../methods/chan.js";
import { METHOD_RESULT } from "../methods/contract.js";
import type { EvidenceScope } from "../tools/evidence-store.js";
import { defineTool, ToolRefusalError } from "../tools/tool.js";
import { frozenPriceSeries } from "../web/evidence.js";
import { orderedWorkflow, type RemoteReview } from "./ordered-workflow.js";
import { dailyHistory } from "./price-review.js";
import type { Workflow, WorkflowContext } from "./registry.js";

const groups = [
  "fractals",
  "strokes",
  "segments",
  "centers",
  "relations",
  "moves",
  "stroke_centers",
  "stroke_moves",
  "divergences",
  "signals",
] as const;
const entity = z
  .object({
    id: z.string(),
    status: z.string(),
    rule_ids: z.array(z.string()),
    parent_ids: z.array(z.string()),
    evidence_ids: z.array(z.string()),
  })
  .catchall(z.json());
const rule = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  lessons: z.string(),
  review: z.string(),
});
const snapshotForLookup = z.object({
  rule_version: z.string(),
  data_version: z.string(),
  rule_references: z.record(z.string(), rule),
  merged_bars: z.array(entity),
  stroke_centers: z.array(entity).default([]),
  stroke_moves: z.array(entity).default([]),
  fractals: z.array(entity),
  strokes: z.array(entity),
  segments: z.array(entity),
  centers: z.array(entity),
  relations: z.array(entity),
  moves: z.array(entity),
  divergences: z.array(entity),
  signals: z.array(entity),
});
const structureLookup = z.object({
  snapshotId: z.string(),
  version: z.string(),
  dataVersion: z.string(),
  structures: z.array(entity),
  parents: z.array(entity),
});

function previous(scope: EvidenceScope | undefined, id: string, tool: string) {
  const record = scope?.get(id);
  if (!scope || record?.tool !== tool || record.run !== scope.run || record.step >= scope.step)
    throw new ToolRefusalError("请引用同一研究任务中已经生成的上游证据。");
  return record;
}

function snapshotRecord(scope: EvidenceScope | undefined, id: string) {
  const method = METHOD_RESULT.parse(previous(scope, id, "analyze_chan").payload);
  return snapshotForLookup.parse(method.details.snapshot);
}

function analysisTool(ctx: WorkflowContext) {
  return defineTool({
    name: "analyze_chan",
    description: "按全市场监控规则核对指定冻结日线，区分笔级和线段级结构，返回截止时点的证据与版本。",
    kind: "compute",
    parallelSafe: true,
    input: z.object({ evidenceId: z.string() }),
    output: METHOD_RESULT,
    async run({ evidenceId }, { signal, evidence }) {
      const series = frozenPriceSeries(previous(evidence, evidenceId, "price_history"));
      if (!series || series.symbol !== ctx.input.symbol || series.bars.some((b) => b.date > ctx.input.date))
        throw new ToolRefusalError("日线快照与研究标的或截止日不一致。");
      const payload = await analyzeChan(series, ctx.input.date, signal);
      return {
        payload,
        summary: payload.summary,
        provenance: {
          source: "全市场监控缠论计算 " + payload.details.rule_version,
          subject: series.symbol,
          as_of: ctx.input.date,
        },
      };
    },
    render(result) {
      return [
        result.summary,
        ...result.notes,
        "候选与确认数量 " + JSON.stringify(result.details.counts),
        "覆盖状态 " + JSON.stringify(result.details.coverage),
        "已确认观察 " + JSON.stringify(result.signals.slice(-5)),
      ];
    },
  });
}

const evidenceTool = defineTool({
  name: "get_chanlun_evidence",
  description: "查询本次结构快照中的对象、直接父结构、规则及原始行情编号。省略对象编号时查看各类最近记录。",
  kind: "compute",
  parallelSafe: true,
  input: z.object({ snapshotId: z.string(), structureIds: z.array(z.string()).optional() }),
  output: structureLookup,
  async run({ snapshotId, structureIds }, { evidence }) {
    const snapshot = snapshotRecord(evidence, snapshotId);
    const all = new Map(
      [snapshot.merged_bars, ...groups.map((k) => snapshot[k])].flat().map((r) => [r.id, r]),
    );
    const structures = structureIds
      ? structureIds.map((id) => {
          const row = all.get(id);
          if (!row) throw new ToolRefusalError("结构不在本次快照中：" + id);
          return row;
        })
      : groups.flatMap((k) => snapshot[k].slice(-1));
    const parents = [...new Set(structures.flatMap((s) => s.parent_ids))].flatMap((id) => all.get(id) ?? []);
    return {
      payload: {
        snapshotId,
        version: snapshot.rule_version,
        dataVersion: snapshot.data_version,
        structures,
        parents,
      },
      provenance: { source: "冻结的缠论结构证据" },
      summary: `已核对 ${structures.length} 个结构及 ${parents.length} 个直接父结构。`,
    };
  },
  render(result) {
    return result.structures.map((row) =>
      JSON.stringify({
        id: row.id,
        level: row.structural_level,
        status: row.status,
        quality: row.quality,
        endpoint: row.endpoint_at,
        confirmed: row.confirmed_at,
        rules: row.rule_ids,
        sources: row.evidence_ids.slice(0, 4),
        invalidation: row.invalidation,
        direction: row.direction,
        kind: row.kind,
        price: row.price,
        zd: row.zd,
        zg: row.zg,
      }),
    );
  },
});

const theoryLookup = z.object({ version: z.string(), rules: z.array(rule) });
const statusLabel: Record<string, string> = { candidate: "仍为候选", unknown: "依据不足", revoked: "已撤销" };
const theoryTool = defineTool({
  name: "get_chanlun_theory",
  description: "从冻结的规则索引读取条款、设计章节、原著课号和校勘状态。",
  kind: "compute",
  parallelSafe: true,
  input: z.object({
    snapshotId: z.string(),
    structureEvidenceId: z.string(),
    ruleIds: z.array(z.string()).optional(),
  }),
  output: theoryLookup,
  async run({ snapshotId, structureEvidenceId, ruleIds }, { evidence }) {
    const snapshot = snapshotRecord(evidence, snapshotId);
    const proof = structureLookup.parse(
      previous(evidence, structureEvidenceId, "get_chanlun_evidence").payload,
    );
    if (proof.snapshotId !== snapshotId) throw new ToolRefusalError("结构证据与指定快照不符。");
    const ids = ruleIds ?? [...new Set(["A01", ...proof.structures.flatMap((s) => s.rule_ids)])];
    const rules = ids.map((id) => {
      const ref = snapshot.rule_references[id];
      if (!ref) throw new ToolRefusalError("本次冻结索引没有此规则：" + id);
      return ref;
    });
    return {
      payload: { version: snapshot.rule_version, rules },
      provenance: { source: "资料空间缠论规则索引" },
      summary: `已核对 ${rules.length} 项规则出处。`,
    };
  },
  render: (result) =>
    result.rules.map((r) => `${r.id} ${r.title}，${r.source}，相关课号 ${r.lessons || "无"}，${r.review}`),
});

export function chanWorkflow(ctx: WorkflowContext, workflow: Workflow, remote?: RemoteReview) {
  return orderedWorkflow(
    ctx,
    workflow,
    [
      {
        tool: dailyHistory(ctx, true),
        args: () => ({ symbol: ctx.input.symbol, period: "1y", end: ctx.input.date }),
      },
      { tool: analysisTool(ctx), args: (r) => ({ evidenceId: r[0]!.evidence! }), retain: true },
      { tool: evidenceTool, args: (r) => ({ snapshotId: r[1]!.evidence! }), retain: true },
      {
        tool: theoryTool,
        args: (r) => ({ snapshotId: r[1]!.evidence!, structureEvidenceId: r[2]!.evidence! }),
        retain: true,
      },
    ],
    (results) => {
      const [raw, snapshot, proof, rules] = results.map((r) => r.evidence!);
      const result = METHOD_RESULT.parse(ctx.evidence.get(snapshot!)?.payload);
      const evidence = structureLookup.parse(ctx.evidence.get(proof!)?.payload);
      const theory = theoryLookup.parse(ctx.evidence.get(rules!)?.payload);
      return [
        `# ${workflow.label}`,
        `离线合成样本。原始日线 [${raw}]。`,
        `${result.summary} [${snapshot}]`,
        ...result.notes,
        ...evidence.structures.map((s) => {
          const when =
            s.status === "confirmed" && s.confirmed_at
              ? `确认日 ${String(s.confirmed_at).slice(0, 10)}`
              : (statusLabel[s.status] ?? s.status);
          return `- ${s.id}，端点日 ${String(s.endpoint_at).slice(0, 10)}，${when}。${s.invalidation ?? ""}`;
        }),
        `结构、候选和确认时间 [${proof}]。规则 ${theory.rules.map((r) => r.id).join("、")} [${rules}]。`,
      ].join("\n\n");
    },
    remote,
  );
}

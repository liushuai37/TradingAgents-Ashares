import { builtinCatalog } from "../agents/catalog.js";
import { lastReport, type Report } from "../cli/report/report.js";
import { emptyTranscript, reduceTranscript } from "../cli/transcript-state.js";
import { loadSettings, resolvePaths } from "../config/index.js";
import { type EventEnvelope, type ModelChunk, type ModelClient, VERSION } from "../contracts/index.js";
import type { ComparisonResult } from "../data/ashares/comparison.js";
import { COMPARISON } from "../data/ashares/comparison-contract.js";
import { MARKET, type MarketStudy, marketObservation } from "../data/ashares/market.js";
import { route } from "../data/router.js";
import { Engine } from "../engine/engine.js";
import type { RemoteReview } from "../extensions/ordered-workflow.js";
import { priceReview } from "../extensions/price-review.js";
import { resolveRunMaterials, type FrozenMaterial } from "../extensions/research-materials.js";
import {
  checkWorkflow,
  ResearchExtensions,
  reviewHook,
  type Workflow,
  type WorkflowContext,
  type WorkflowExecution,
  type WorkflowHook,
  workflowCatalog,
} from "../extensions/registry.js";
import { specialWorkflow } from "../extensions/special-workflow.js";
import { marketWorkflow } from "../methods/market-workflows.js";
import { providerOf } from "../models/providers.js";
import { comparisonObservation, comparisonTool } from "../tools/ashare-comparison.js";
import { marketTitles, marketTool, requestedMarketKind } from "../tools/ashare-market.js";
import { EvidenceStore } from "../tools/evidence-store.js";
import { afterTrigger, AUTOMATIC_TRIGGER, validateTrigger, type AutomaticTrigger } from "../tools/automatic-trigger.js";
import { automaticResearch } from "./automatic-research.js";
import { COCKPIT, cockpitObservation, cockpitTool, type CockpitRecord } from "../tools/cockpit-snapshot.js";
import { describeFrameworks, FRAMEWORK_SNAPSHOTS, frameworkSnapshotsTool, type FrameworkSnapshot } from "../tools/framework-snapshots.js";
import { checkedDisclosure, type FrozenDisclosure } from "../tools/frozen-dragon-disclosures.js";
import { checkedRotation, frozenRotationTool, type FrozenRotation } from "../tools/frozen-sector-rotation.js";
import { BARS, priceHistoryTool } from "../tools/price-history.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/tool.js";
import { tushareDatasetTool } from "../tools/tushare-dataset.js";
import type { ResearchConfigSnapshot } from "./config-contract.js";
import {
  type ComparisonSnapshot,
  comparisonSnapshot,
  type DatasetSnapshot,
  datasetSnapshot,
  type ExtensionSnapshot,
  extensionSnapshot,
  type MarketSnapshot,
  marketSnapshot,
  type PriceSeries,
  priceSeries,
} from "./evidence.js";
import { openSessionMcp } from "./extensions/mcp.js";
import { historyInstruction } from "./extensions/history-retrieval.js";
import { relativeCloses } from "./relative-closes.js";
import { routeBindings } from "./runtime-settings.js";
import { type ResearchSessionContext, sessionHistory } from "./session-context.js";

export type ResearchInput = {
  materials?: readonly FrozenMaterial[];
  symbol: string;
  date: string;
  question: string;
  mode: "offline" | "tushare";
  config?: ResearchConfigSnapshot | null;
  comparisonId?: string;
  workflowId?: string;
  comparison?: ComparisonResult;
  marketId?: string;
  cockpitSnapshotId?: string;
  cockpitSnapshot?: CockpitRecord;
  automaticEventId?: string;
  automaticTrigger?: AutomaticTrigger;
  frozenDisclosure?: FrozenDisclosure;
  frozenRotation?: FrozenRotation;
  market?: MarketStudy;
  frameworkInstanceIds?: string[];
  frameworkSnapshots?: FrameworkSnapshot[];
  sessionContext?: ResearchSessionContext;
};

/** The offline model exercises the same research tools and evidence stream as a model-backed task. */
function offlineEngine({ input, providers, evidence, initialHistory, materials }: WorkflowContext): Engine {
  const { symbol, date } = input;
  const performance = comparisonTool(input);
  const market = marketTool(input);
  const frameworks = input.frameworkSnapshots?.length ? frameworkSnapshotsTool(input.frameworkSnapshots, symbol) : null;
  const cockpit = input.cockpitSnapshot ? cockpitTool(input.cockpitSnapshot) : null;
  const rotation = input.frozenRotation ? frozenRotationTool(input.frozenRotation) : null;
  const attachments = [...(frameworks ? [frameworks] : []), ...(cockpit ? [cockpit] : []), ...(rotation ? [rotation] : [])];
  const requestedKind =
    input.market?.kind ??
    requestedMarketKind(input.question) ??
    (symbol === "A股市场" ? "breadth" : undefined);
  const compare =
    input.comparison !== undefined ||
    /相对表现|相对强弱|超额|跑[赢输]|(?:相对|对比|比较).*(?:行业|市场|指数|大盘)|(?:行业|市场|指数|大盘).*(?:对比|比较)|relative performance|outperform|underperform/i.test(
      input.question,
    );
  const toolCall =
    requestedKind && !input.comparison
      ? { name: market.name, callId: "market-study", args: { kind: requestedKind } }
      : compare
        ? { name: performance.name, callId: "relative-performance", args: {} }
        : { name: "price_history", callId: "daily-bars", args: { symbol, period: "5d", end: date } };
  const client: ModelClient = {
    model: "offline-fixture",
    async *stream(request): AsyncGenerator<ModelChunk> {
      const last = request.messages.at(-1);
      const usage = { inputTokens: 0, outputTokens: 0 };
      if (last?.role !== "tool") {
        for (const tool of attachments) yield { type: "tool-call", name: tool.name, callId: tool.name, args: {} };
        if (!attachments.length || input.comparison || input.market) yield { type: "tool-call", ...toolCall };
        yield { type: "finish", reason: "tool-calls", usage };
        return;
      }
      const records = last.results.map((r) => r.evidence ? evidence.get(r.evidence) : undefined);
      const cockpitResult = records.find((r) => r && r.tool === cockpit?.name);
      if (cockpitResult) {
        const observation=COCKPIT.parse(cockpitResult.payload);
        yield {type:"text",text:`# 驾驶舱观察\n\n${cockpitObservation(observation)} [${cockpitResult.id}]\n\n`};
      }
      const frameworkResult = records.find((r) => r && r.tool === frameworks?.name);
      const rotationResult = records.find((r) => r && r.tool === rotation?.name);
      if (rotationResult) yield {type:"text",text:`板块轮动原始行业截面 [${rotationResult.id}]。\n\n`};
      if (frameworkResult) {
        const rows = FRAMEWORK_SNAPSHOTS.parse(frameworkResult.payload).frameworks;
        yield { type: "text", text: `# ${symbol} 框架观察\n\n${describeFrameworks(rows)} [${frameworkResult.id}]\n\n` };
      }
      if ((frameworkResult || cockpitResult) && !input.comparison && !input.market) {
        yield { type:"finish",reason:"stop",usage };
        return;
      }
      const result = last.results.find((r) => r.evidence !== frameworkResult?.id && r.evidence !== cockpitResult?.id && r.evidence !== rotationResult?.id)
        ?? last.results[0];
      const record = result?.evidence ? evidence.get(result.evidence) : undefined;
      if (record?.tool === market.name) {
        const saved = MARKET.parse(record.payload);
        yield {
          type: "text",
          text: `# ${marketTitles[saved.kind]}\n\n${marketObservation(saved)}[${record.id}]\n\n数据来源：${saved.data.source}。${saved.data.notes.join(" ")} [${record.id}]`,
        };
        yield { type: "finish", reason: "stop", usage };
        return;
      }
      if (record?.tool === performance.name) {
        const saved = COMPARISON.parse(record.payload);
        yield {
          type: "text",
          text: `# ${symbol} 离线相对表现\n\n${comparisonObservation(saved)}[${record.id}]\n\n数据来源：${saved.source}。${saved.notes.join(" ")} [${record.id}]`,
        };
        yield { type: "finish", reason: "stop", usage };
        return;
      }
      const bars = BARS.safeParse(record?.payload);
      if (!record || !bars.success || !bars.data.dates.length) {
        const message = result?.isError ? result.output : "指定区间没有可用的离线日线数据。";
        yield { type: "error", error: { kind: "provider", message, retryable: false } };
        return;
      }
      const { dates, closes, currency, price_basis } = bars.data;
      const rows = dates.map((day, i) => `| ${day} | ${closes[i]?.toFixed(2) ?? "缺失"} |`);
      const answer = [
        `# ${symbol} 离线行情摘要`,
        `${closeObservation(dates, closes)}[${record.id}]`,
        `本次离线演示使用合成样本，按固定模板汇总截至 ${date} 的可用日线。样本共有 ${dates.length} 条记录。[${record.id}]`,
        `计价货币为 ${currency ?? "未提供"}，价格口径为 ${price_basis ?? "未提供"}。[${record.id}]`,
        ["| 交易日期 | 收盘价 |", "| --- | ---: |", ...rows].join("\n"),
      ].join("\n\n");
      yield { type: "text", text: answer };
      yield { type: "finish", reason: "stop", usage };
    },
  };
  const history = priceHistoryTool(
    route(providers).capabilities.priceHistory,
    () => new Date(`${date}T12:00:00Z`),
  );
  return new Engine({
    client,
    evidence,
    ...(initialHistory ? { initialHistory } : {}),
    version: VERSION,
    signUpNudge: false,
    registry: new ToolRegistry([history, performance, market, ...attachments], materials?.toolNotes),
    main: {
      name: "main",
      system: ["离线投研样本摘要", materials?.prompt].filter(Boolean).join("\n\n"),
      tools: [history.name, performance.name, market.name, ...attachments.map(t=>t.name)],
      caps: { steps: 2 },
    },
  });
}

export function closeObservation(dates: string[], closes: (number | null)[]): string {
  const {
    base: first,
    last,
    change,
  } = relativeCloses(dates.map((date, i) => ({ date, close: closes[i] ?? null })));
  if (!first || !last) return "合成样本中没有有效收盘价。";
  if (first === last) return `合成样本中仅 ${first.date} 有有效收盘价 ${first.close.toFixed(2)} 元。`;
  const range = `合成样本中，${first.date} 收盘 ${first.close.toFixed(2)} 元，${last.date} 收盘 ${last.close.toFixed(2)} 元`;
  if (change === null) return `${range}。起始收盘价为零，区间涨跌幅无法计算。`;
  return `${range}，区间涨跌幅为 ${change.toFixed(2)}%。`;
}

async function liveSettings(input: ResearchInput) {
  const { config } = input;
  const paths = resolvePaths();
  const options = config?.source === "tushare" ? config : undefined;
  const settings = await loadSettings(process.env, {
    paths,
    ...(options
      ? { flags: { model: options.modelProfile, reasoning: options.reasoning ?? "provider-default" } }
      : {}),
  });
  const { model } = settings;
  if (!model) throw new Error("请先按 TradingAgents 的模型配置说明设置研究模型，再运行 Tushare 研究。");
  if (options) {
    const routing = routeBindings(model, process.env);
    if (
      `${model.provider}/${model.model}` !== options.modelProfile ||
      (options.modelBinding && routing.modelBinding !== options.modelBinding) ||
      (options.sourceBinding && routing.sourceBinding !== options.sourceBinding)
    ) {
      throw new Error("任务保存的模型或数据源与当前服务端路由不匹配。");
    }
  }
  const { resolveContextWindow } = await import("../engine/factory.js");
  const context = await resolveContextWindow(model, { chatgptAuthPath: paths.chatgptAuth });
  return { model, settings, options, paths, context };
}

async function liveEngine(
  { providers, input, evidence, roles, initialHistory, materials }: WorkflowContext,
  archiveTools: readonly Tool[],
): Promise<Engine> {
  const { model, settings, options, paths, context } = await liveSettings(input);
  const { createEngine } = await import("../engine/factory.js");
  const { symbol, date } = input;
  const dataset = tushareDatasetTool(symbol, date);
  const performance = comparisonTool(input);
  const market = marketTool(input);
  const catalog = builtinCatalog();
  catalog.agents.push({ ...roles.resolve("ashare_analyst")(), source: "Tushare" });
  return createEngine({
    model,
    evidence,
    ...(materials ? { systemAppendix: materials.prompt, toolUsageNotes: materials.toolNotes } : {}),
    ...(initialHistory ? { initialHistory } : {}),
    providers,
    sourceTools: [dataset, performance, market, ...archiveTools, ...(input.frozenRotation ? [frozenRotationTool(input.frozenRotation)] : []), ...(input.cockpitSnapshot ? [cockpitTool(input.cockpitSnapshot)] : []), ...(input.frameworkSnapshots?.length
      ? [frameworkSnapshotsTool(input.frameworkSnapshots, symbol)] : [])],
    catalog,
    dataAsOf: new Date(`${date}T12:00:00Z`),
    version: VERSION,
    limits: options?.limits ?? settings.limits,
    secrets: settings.keys,
    chatgptAuthPath: paths.chatgptAuth,
    contextWindow: context.window,
    modelLimits: {
      ...(context.input ? { input: context.input } : {}),
      ...(context.output ? { output: context.output } : {}),
    },
  });
}

type ResearchObserver = (
  envelope: EventEnvelope,
  snapshot?: PriceSeries,
  table?: DatasetSnapshot,
  comparison?: ComparisonSnapshot,
  market?: MarketSnapshot,
  extension?: ExtensionSnapshot,
) => void;

const orderedFactories = new Map<
  string,
  (
    ctx: WorkflowContext,
    flow: Workflow,
    remote?: RemoteReview,
  ) => WorkflowExecution | Promise<WorkflowExecution>
>([
  ["price-review", priceReview],
  ["chan-theory", specialWorkflow],
  ["dragon-tiger", specialWorkflow],
  ["leader-stock", marketWorkflow],
  ["limit-sentiment", marketWorkflow],
  ["sector-rotation", marketWorkflow],
]);

async function prepareOrdered(ctx: WorkflowContext, workflow: Workflow) {
  const make = orderedFactories.get(workflow.id);
  if (!make) throw new Error("未注册专项研究工厂。");
  if (ctx.input.mode === "offline") return make(ctx, workflow);
  return make(ctx, workflow, await remoteReview(ctx.input));
}

async function remoteReview(input: ResearchInput): Promise<RemoteReview> {
  const { model, settings, options, paths, context } = await liveSettings(input);
  const limits = options?.limits ?? settings.limits;
  const client = providerOf(model).client({
    stallMs: limits.modelStallMs,
    chatgptAuthPath: paths.chatgptAuth,
    secrets: settings.keys,
  });
  return {
    client,
    limits,
    contextWindow: context.window,
    ...(context.output
      ? { maxOutputTokens: Math.min(context.output, limits.output.stepTokens) }
      : { maxOutputTokens: limits.output.stepTokens }),
  };
}

function generalHook(input: ResearchInput): WorkflowHook {
  return {
    before() {
      if (input.automaticEventId || input.automaticTrigger) {
        const t = validateTrigger(AUTOMATIC_TRIGGER.parse(input.automaticTrigger));
        const captured = t.frameworks.filter((f) => f.status === "captured");
        const rows = input.frameworkSnapshots ?? [];
        checkedDisclosure(input.frozenDisclosure, t, rows);
        checkedRotation(input.frozenRotation, rows, input.symbol, t);
        if (t.id !== input.automaticEventId || t.mode !== input.mode || t.signal.tradeDate !== input.date ||
            t.signal.symbol !== input.symbol || t.signal.historicalReplay || !t.signal.triggerEligible ||
            t.signal.operation === "withdrawn" || captured.length !== rows.length ||
            captured.some((f, i) => {
              const row = rows[i];
              return !row || f.instanceId !== row.instanceId || f.observationId !== row.observationId ||
                f.frameworkId !== row.frameworkId || f.period !== row.samplingPeriod ||
                (f.triggered && (row.stateId !== t.signal.sourceRef.stateId || row.dataVersion !== t.signal.sourceRef.dataVersion)) ||
                [row.consumedAt, row.availableAt].some(at => at && afterTrigger(at, t.signal.knownAt));
            }) || input.cockpitSnapshotId || input.cockpitSnapshot || input.comparison || input.comparisonId ||
            input.market || input.marketId)
          throw new Error("自动研究与本轮信号、账户或冻结观察不匹配。");
      } else {
        checkedRotation(input.frozenRotation, input.frameworkSnapshots ?? [], input.symbol);
      }
      if (input.cockpitSnapshotId || input.cockpitSnapshot) {
        const snapshot=COCKPIT.parse(input.cockpitSnapshot);
        if(snapshot.id!==input.cockpitSnapshotId || snapshot.mode!==input.mode || snapshot.asOf!==input.date)
          throw new Error("驾驶舱观察与本轮绑定的版本、日期或账户不符。");
      }
      if (input.frameworkInstanceIds?.length || input.frameworkSnapshots?.length) {
        const rows = FRAMEWORK_SNAPSHOTS.parse({ frameworks: input.frameworkSnapshots }).frameworks;
        if (rows.length !== input.frameworkInstanceIds?.length || rows.some((r, i) =>
          r.instanceId !== input.frameworkInstanceIds?.[i] || r.symbol !== input.symbol || r.asOf > input.date)) {
          throw new Error("框架观察与本轮选择、研究证券或截止日不符。");
        }
      }
      if (
        input.marketId &&
        (input.symbol !== "A股市场" ||
          !input.market ||
          input.market.data.query.asOf !== input.date ||
          input.market.data.query.mode !== input.mode)
      )
        throw new Error("市场研究快照缺失或与任务日期、来源不一致。");
      if (
        input.comparisonId &&
        (!input.comparison ||
          input.comparison.query.symbol !== input.symbol ||
          input.comparison.query.mode !== input.mode ||
          input.comparison.query.asOf !== input.date)
      ) {
        throw new Error("相对表现快照缺失或与任务的标的、日期、来源不一致。");
      }
    },
    accept(sources) {
      if (input.automaticEventId && !sources.some((s) => s.tool === "read_automatic_trigger"))
        throw new Error("报告缺少当轮自动研究触发证据。");
      if (input.cockpitSnapshotId && !sources.some(s=>s.tool==="read_cockpit_snapshot" || s.tool==="query_cockpit_snapshot"))
        throw new Error("报告缺少本轮选定的驾驶舱快照引用。");
      if (input.frameworkInstanceIds?.length && !sources.some((s) => s.tool === "read_framework_snapshots"))
        throw new Error("报告缺少本轮选定的框架观察引用。");
      const tool = input.marketId ? "ashare_market" : input.comparisonId ? "ashare_comparison" : undefined;
      if (tool && !sources.some((s) => s.tool === tool))
        throw new Error(
          input.marketId ? "模型报告未引用用户选定的市场快照。" : "模型报告未引用用户选定的相对表现快照。",
        );
    },
  };
}

export function researchExtensions() {
  const registry = new ResearchExtensions();
  for (const descriptor of workflowCatalog.workflows) {
    if (orderedFactories.has(descriptor.id))
      registry.register({ descriptor, prepare: prepareOrdered, hooks: () => [reviewHook(descriptor)] });
    else if (descriptor.id === "general")
      registry.register({
        descriptor,
        hooks: (input) => [generalHook(input)],
        prepare: async (ctx) => {
          if (ctx.input.automaticTrigger) {
            const trigger = validateTrigger(AUTOMATIC_TRIGGER.parse(ctx.input.automaticTrigger));
            const remote = ctx.input.mode === "tushare" ? await remoteReview(ctx.input) : undefined;
            const archive = remote
              ? await openSessionMcp(ctx.input.date, ctx.signal, { ...ctx.input, historyOnly: true })
              : undefined;
            try {
              const execution = automaticResearch(ctx, trigger, remote, archive?.tools);
              return archive ? { ...execution, close: archive.close } : execution;
            } catch (error) {
              await archive?.close();
              throw error;
            }
          }
          const retainedTools = ctx.input.frameworkSnapshots?.length ? ["read_framework_snapshots"] : [];
          if (ctx.input.frozenRotation) retainedTools.push("read_frozen_sector_rotation");
          if (ctx.input.cockpitSnapshotId) retainedTools.push("read_cockpit_snapshot");
          if (ctx.input.mode === "offline") return { engine: offlineEngine(ctx), retainedTools };
          const archive = await openSessionMcp(ctx.input.date, ctx.signal, ctx.input);
          try {
            const engine = await liveEngine(ctx, archive?.tools ?? []);
            return archive
              ? { engine, retainedTools: [...retainedTools, ...archive.tools.map((tool) => tool.name)], close: archive.close }
              : { engine, retainedTools };
          } catch (error) {
            await archive?.close();
            throw error;
          }
        },
      });
    else throw new Error(`缺少工作流工厂：${descriptor.id}`);
  }
  return registry;
}

/** A task owns its registry selection, evidence, lifecycle and external sessions. */
export async function runResearch(
  input: ResearchInput,
  onEvent: ResearchObserver,
  signal?: AbortSignal,
  extensions = researchExtensions(),
): Promise<Report> {
  signal?.throwIfAborted();
  const workflow = extensions.workflows.resolve(input.workflowId ?? "general");
  checkWorkflow(input, workflow.descriptor);
  const hooks = workflow.hooks?.(input) ?? [];
  let execution: WorkflowExecution | undefined;
  try {
    for (const hook of hooks) hook.before?.(input, workflow.descriptor);
    const initialHistory = input.automaticTrigger ? [] : sessionHistory(input.sessionContext, input.date);
    const materials = resolveRunMaterials(input);
    const ctx = {
      input,
      ...(materials ? { materials } : {}),
      evidence: new EvidenceStore(),
      ...(initialHistory.length ? { initialHistory } : {}),
      providers: extensions.providersFor(input.mode, input.date, workflow.descriptor.id),
      roles: extensions.roles,
      ...(signal ? { signal } : {}),
    };
    execution = await workflow.prepare(ctx, workflow.descriptor);
    return await collectReport(ctx, execution, hooks, onEvent);
  } catch (error) {
    for (const hook of hooks) hook.failed?.(error);
    throw error;
  } finally {
    await execution?.close?.();
  }
}

async function collectReport(
  { input, evidence, signal }: WorkflowContext,
  { engine, retainedTools = [] }: WorkflowExecution,
  hooks: WorkflowHook[],
  onEvent: ResearchObserver,
) {
  const question = [
    input.question,
    ...(retainedTools.includes("search_research_history") ? [historyInstruction] : []),
    ...(input.cockpitSnapshotId ? ["调用 read_cockpit_snapshot 并引用本轮被冻结的市场、覆盖及账户观察。"] : []),
    ...(input.frameworkSnapshots?.length ? ["调用 read_framework_snapshots，按各观察日、采样周期和规则版本分析用户选定的全部框架，引用其证据编号。"] : []),
    input.automaticEventId
      ? `根据本次冻结证据研判 ${input.symbol}。按触发时的知识边界说明确认或修订及其适用范围，资料缺失时明确说明。`
      : input.symbol === "A股市场"
      ? `研究范围为 A 股市场，数据截止日 ${input.date}。用 ashare_market 查证市场广度或行业轮动，请引用证据并标明覆盖范围。`
      : `研究标的 ${input.symbol}，数据截止日 ${input.date}。查询日线时将 end 设为该日，以工具实际返回的价格口径、交易日期和来源为准，请标明数据缺口并引用证据。`,
    ...(input.market
      ? [
          `请调用 ashare_market({}) 读取用户选定的${marketTitles[input.market.kind]}快照，并在报告中引用该工具证据。`,
        ]
      : []),
    ...(input.comparison
      ? [
          `用户选定的相对表现快照：${comparisonObservation(input.comparison)} 请调用 ashare_comparison({}) 取得该快照的证据编号；用它解释差额并在报告中引用。`,
        ]
      : []),
  ].join("\n\n");
  const turn = engine.ask(question, signal ? { signal } : {});
  let transcript = emptyTranscript;
  for await (const envelope of turn.events) {
    for (const hook of hooks) hook.observe?.(envelope);
    if (envelope.event.type === "turn.completed") {
      if (input.automaticEventId && envelope.event.missingCitations?.length)
        throw new Error("自动研究报告引用了该轮没有生成的证据。");
      const sources = envelope.event.sources ?? [];
      for (const hook of hooks) hook.accept?.(sources);
    }
    transcript = reduceTranscript(transcript, envelope);
    onEvent(
      envelope,
      priceSeries(envelope, evidence),
      datasetSnapshot(envelope, evidence),
      comparisonSnapshot(envelope, evidence),
      marketSnapshot(envelope, evidence),
      extensionSnapshot(envelope, evidence, retainedTools),
    );
  }
  const outcome = await turn.outcome;
  if (outcome.status === "failed") throw new Error(outcome.error?.message ?? "研究失败。");
  if (outcome.status === "cancelled") throw new Error("研究已取消。");
  const report = lastReport(transcript.done, {
    session: engine.session,
    model: engine.model,
    version: VERSION,
  });
  if (!report) throw new Error("本次研究未生成报告。");
  return report;
}

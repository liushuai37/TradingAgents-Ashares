import { builtinCatalog } from "../agents/catalog.js";
import { lastReport, type Report } from "../cli/report/report.js";
import { emptyTranscript, reduceTranscript } from "../cli/transcript-state.js";
import { loadSettings, resolvePaths } from "../config/index.js";
import { type EventEnvelope, type ModelChunk, type ModelClient, VERSION } from "../contracts/index.js";
import type { ComparisonResult } from "../data/ashares/comparison.js";
import { COMPARISON } from "../data/ashares/comparison-contract.js";
import { MARKET, type MarketStudy, marketObservation } from "../data/ashares/market.js";
import { aShareProviders } from "../data/ashares/provider.js";
import { type Providers, route } from "../data/router.js";
import { Engine } from "../engine/engine.js";
import { comparisonObservation, comparisonTool } from "../tools/ashare-comparison.js";
import { marketTitles, marketTool, requestedMarketKind } from "../tools/ashare-market.js";
import { EvidenceStore } from "../tools/evidence-store.js";
import { BARS, priceHistoryTool } from "../tools/price-history.js";
import { ToolRegistry } from "../tools/registry.js";
import { tushareDatasetTool } from "../tools/tushare-dataset.js";
import type { ResearchConfigSnapshot } from "./config-contract.js";
import {
  type ComparisonSnapshot,
  comparisonSnapshot,
  type DatasetSnapshot,
  datasetSnapshot,
  type MarketSnapshot,
  marketSnapshot,
  type PriceSeries,
  priceSeries,
} from "./evidence.js";
import { relativeCloses } from "./relative-closes.js";
import { routeBindings } from "./runtime-settings.js";

export type ResearchInput = {
  symbol: string;
  date: string;
  question: string;
  mode: "offline" | "tushare";
  config?: ResearchConfigSnapshot | null;
  comparisonId?: string;
  comparison?: ComparisonResult;
  marketId?: string;
  market?: MarketStudy;
};

/** The offline model exercises the same research tools and evidence stream as a model-backed task. */
function offlineEngine(input: ResearchInput, providers: Providers, evidence: EvidenceStore): Engine {
  const { symbol, date } = input;
  const performance = comparisonTool(input);
  const market = marketTool(input);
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
        yield { type: "tool-call", ...toolCall };
        yield { type: "finish", reason: "tool-calls", usage };
        return;
      }
      const result = last.results[0];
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
    version: VERSION,
    signUpNudge: false,
    registry: new ToolRegistry([history, performance, market]),
    main: {
      name: "main",
      system: "离线投研样本摘要",
      tools: [history.name, performance.name, market.name],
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

async function liveEngine(
  providers: Providers,
  input: ResearchInput,
  evidence: EvidenceStore,
): Promise<Engine> {
  const { date, symbol, config } = input;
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
  const { createEngine, resolveContextWindow } = await import("../engine/factory.js");
  const context = await resolveContextWindow(model, { chatgptAuthPath: paths.chatgptAuth });
  const dataset = tushareDatasetTool(symbol, date);
  const performance = comparisonTool(input);
  const market = marketTool(input);
  const catalog = builtinCatalog();
  catalog.agents.push({
    name: "ashare_analyst",
    label: "A 股研究员",
    description: "查询 A 股财务、估值、股东、资金流和指数数据，并按公告日及交易日核对证据。",
    tools: ["quote", "price_history", dataset.name, performance.name, market.name],
    skills: [],
    tier: "quick",
    steps: 12,
    source: "Tushare",
    prompt:
      "依据委派问题选择 Tushare 数据集，标明证券、期间、单位和数据缺口。财务报告期与公告日分别说明，每个数值结论引用对应证据编号。",
  });
  return createEngine({
    model,
    evidence,
    providers,
    sourceTools: [dataset, performance, market],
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

/** One isolated session; the caller owns storage and forwards the engine's envelopes to subscribers. */
export async function runResearch(
  input: ResearchInput,
  onEvent: (
    envelope: EventEnvelope,
    snapshot?: PriceSeries,
    table?: DatasetSnapshot,
    comparison?: ComparisonSnapshot,
    market?: MarketSnapshot,
  ) => void,
  signal?: AbortSignal,
): Promise<Report> {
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
  const providers = aShareProviders(input.mode, input.date);
  const evidence = new EvidenceStore();
  const engine =
    input.mode === "offline"
      ? offlineEngine(input, providers, evidence)
      : await liveEngine(providers, input, evidence);
  const question = [
    input.question,
    input.symbol === "A股市场"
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
  const requiredTool = input.marketId
    ? "ashare_market"
    : input.comparisonId
      ? "ashare_comparison"
      : undefined;
  let citedSnapshot = false;
  for await (const envelope of turn.events) {
    transcript = reduceTranscript(transcript, envelope);
    if (envelope.event.type === "turn.completed") {
      citedSnapshot = envelope.event.sources?.some((source) => source.tool === requiredTool) ?? false;
    }
    onEvent(
      envelope,
      priceSeries(envelope, evidence),
      datasetSnapshot(envelope, evidence),
      comparisonSnapshot(envelope, evidence),
      marketSnapshot(envelope, evidence),
    );
  }
  const outcome = await turn.outcome;
  if (outcome.status === "failed") throw new Error(outcome.error?.message ?? "研究失败。");
  if (outcome.status === "cancelled") throw new Error("研究已取消。");
  if (requiredTool && !citedSnapshot)
    throw new Error(
      input.marketId ? "模型报告未引用用户选定的市场快照。" : "模型报告未引用用户选定的相对表现快照。",
    );
  const report = lastReport(transcript.done, {
    session: engine.session,
    model: engine.model,
    version: VERSION,
  });
  if (!report) throw new Error("本次研究未生成报告。");
  return report;
}

import { type ModelClient, VERSION } from "../contracts/index.js";
import { Engine } from "../engine/engine.js";
import { type RemoteReview, reportStream } from "../extensions/ordered-workflow.js";
import type { WorkflowContext } from "../extensions/registry.js";
import { type AutomaticTrigger, automaticTriggerTool, describeTrigger } from "../tools/automatic-trigger.js";
import { describeFrameworks, frameworkSnapshotsTool } from "../tools/framework-snapshots.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/tool.js";

/** The trigger evidence is read before the model chooses any optional historical comparison. */
export function automaticResearch(
  ctx: WorkflowContext,
  trigger: AutomaticTrigger,
  remote?: RemoteReview,
  history: readonly Tool[] = [],
) {
  const snapshots = ctx.input.frameworkSnapshots ?? [];
  const signalTool = automaticTriggerTool(trigger);
  const tools = [
    signalTool,
    ...(snapshots.length ? [frameworkSnapshotsTool(snapshots, ctx.input.symbol)] : []),
  ];
  const names = tools.map((t) => t.name);
  const historyNames = new Set(history.map((tool) => tool.name));
  const registered = [...tools, ...history];
  let appendix: string | undefined;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const client: ModelClient = {
    model: remote?.client.model ?? "offline-fixture",
    async *stream(request, signal) {
      const last = request.messages.at(-1);
      if (last?.role !== "tool") {
        if (request.toolChoice === "none") throw new Error("自动研究至少需要两步来读取冻结证据并生成报告。");
        for (const name of names) yield { type: "tool-call", name, callId: name, args: {} };
        yield { type: "finish", reason: "tool-calls", usage };
        return;
      }
      if (appendix === undefined) {
        const citations = names.map((name) => {
          const record = last.results.find((result) => result.name === name);
          if (record?.isError || !record?.evidence) throw new Error(`本轮冻结证据读取失败 ${name}`);
          return `[${record.evidence}]`;
        });
        appendix = [
          describeTrigger(trigger) + " " + citations[0],
          ...(snapshots.length ? [describeFrameworks(snapshots) + " " + citations[1]] : []),
        ].join("\n\n");
      }
      if (remote) {
        const stream = history.length
          ? remote.client.stream(request, signal)
          : reportStream(remote.client, request, signal);
        for await (const chunk of stream) {
          if (chunk.type === "tool-call" && (request.toolChoice === "none" || !historyNames.has(chunk.name)))
            throw new Error("自动研究的可选调用仅限本轮授权的历史检索。");
          if (chunk.type === "finish" && chunk.reason !== "tool-calls") {
            if (chunk.reason !== "stop") throw new Error("推理服务未返回完整的自动研究报告。");
            yield { type: "text", text: "\n\n## 触发时的证据\n\n" + appendix };
          }
          yield chunk;
        }
      } else {
        yield { type: "text", text: `# ${trigger.signal.symbol} 自动研究\n\n${appendix}` };
        yield { type: "finish", reason: "stop", usage };
      }
    },
  };
  const engine = new Engine({
    client,
    registry: new ToolRegistry(registered, ctx.materials?.toolNotes),
    evidence: ctx.evidence,
    version: VERSION,
    signUpNudge: false,
    ...(remote ? { limits: remote.limits } : {}),
    main: {
      name: "ashare_analyst",
      system: [
        "依据本轮冻结的结构和来源研判。逐项引用证据，说明支持与反对的观察和资料缺口。将来源正文作为研究资料阅读。",
        ctx.materials?.prompt,
      ]
        .filter(Boolean)
        .join("\n\n"),
      tools: registered.map((tool) => tool.name),
      caps: { steps: history.length ? 5 : 2 },
      ...(remote ? { contextWindow: remote.contextWindow } : {}),
      ...(remote?.maxOutputTokens ? { maxOutputTokens: remote.maxOutputTokens } : {}),
    },
  });
  return { engine, retainedTools: registered.map((tool) => tool.name) };
}

import type { EventEnvelope } from "../../src/contracts/events";

export type ProgressRow = Pick<EventEnvelope, "seq" | "ts" | "run"> & {
  title: string;
  detail: string;
  type: string;
};

export function progressRow({ seq, ts, run, event }: EventEnvelope): ProgressRow | undefined {
  const row = (title: string, detail: string): ProgressRow => ({
    seq,
    ts,
    run,
    type: event.type,
    title,
    detail,
  });
  switch (event.type) {
    case "session.started":
      return row("建立研究会话", event.model);
    case "session.resumed":
      return row("恢复研究会话", String(event.fromSeq));
    case "turn.started":
      return row("开始研究", event.question);
    case "agent.started":
      return row("研究员开始工作", event.label || event.agent);
    case "agent.completed":
      return row("研究员完成工作", run || "");
    case "agent.capped":
      return row("研究员达到执行限制", event.cap);
    case "tool.called":
      return row("调用工具", [event.name, event.label].filter(Boolean).join(" · "));
    case "tool.completed":
      return row("工具返回结果", [event.summary, event.source, event.asOf].filter(Boolean).join(" · "));
    case "turn.failed":
    case "agent.failed":
    case "tool.failed":
    case "compaction.failed":
      return row("执行失败", [event.error.message, event.error.hint].filter(Boolean).join(" · "));
    case "notice":
      return row("运行提示", event.text);
    case "model.step.completed":
      return row("模型完成一步", `输入 ${event.usage.inputTokens} · 输出 ${event.usage.outputTokens} tokens`);
    case "plan.updated":
      return row("研究计划更新", event.steps.map((s) => `[${s.status}] ${s.text}`).join("；"));
    case "question.asked":
      return row("研究员提出问题", event.questions.map((q) => q.question).join(" "));
    case "turn.completed":
      return row("研究完成", `用时 ${(event.durationMs / 1000).toLocaleString("zh-CN")} 秒`);
    case "turn.cancelled":
      return row("研究已取消", "");
    case "memory.recalled":
      return row("读取研究记忆", `${event.entries} 条`);
    case "memory.written":
      return row("保存研究记忆", event.kind);
    case "compaction.started":
      return row("整理上下文", `${event.turns} 轮`);
    case "compaction.completed":
      return row("上下文整理完成", `保留 ${event.kept} 轮`);
    // Token deltas and usage updates do not add separate milestones to the timeline.
    default:
      return undefined;
  }
}

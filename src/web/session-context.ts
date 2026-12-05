import { isCalendarDate } from "../contracts/dates.js";
import type { Message } from "../contracts/index.js";

export type ResearchSessionContext = {
  sessionId: string;
  runs: readonly { runId: string; date: string; question: string; answer: string }[];
};

function archivedText(text: string): string {
  // Reports may contain model citations or the reference numbers rendered in the console.
  return text
    .replace(/\[\s*e?[1-9]\d*(?:\s*[,;\u2013\u2014-]\s*e?[1-9]\d*)*\s*\]/gi, "〔历史引用〕")
    .replace(/\be[1-9]\d*\b/gi, "〔历史引用〕")
    .trim()
    .slice(0, 2000);
}

export function sessionHistory(context: ResearchSessionContext | undefined, asOf: string): Message[] {
  if (!context?.sessionId || !Array.isArray(context.runs) || !isCalendarDate(asOf)) return [];
  return context.runs
    .filter(
      (run) =>
        run &&
        isCalendarDate(run.date) &&
        run.date <= asOf &&
        typeof run.question === "string" &&
        run.question.trim() &&
        typeof run.answer === "string" &&
        run.answer.trim(),
    )
    .slice(-3)
    .flatMap((run): Message[] => [
      { role: "user", text: `历史会话问题（研究日 ${run.date}）\n${archivedText(run.question)}` },
      {
        role: "assistant",
        parts: [
          {
            type: "text",
            text: `历史报告节选（研究日 ${run.date}，仅供回顾，当前研究须重新取证）\n${archivedText(run.answer)}`,
          },
        ],
      },
    ]);
}

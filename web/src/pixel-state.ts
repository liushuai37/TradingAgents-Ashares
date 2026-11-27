import type { Event, EventEnvelope } from "../../src/contracts/events";
import { type NodeStatus, researchFlow, type TaskStatus } from "./flow-model";
import type { ProgressRow } from "./progress";
import { activeTask } from "./task-data";

export type PixelSeat = {
  run: string;
  label: string;
  status: NodeStatus | "interrupted" | "unconfirmed";
};
export type PixelEntry = {
  seq: number;
  ts: string;
  run?: string;
  actor: string;
  kind: "activity" | "tool" | "speech" | "report" | "error";
  label: string;
  text: string;
  evidence?: string;
};
export type PixelFrame = {
  seats: PixelSeat[];
  entries: PixelEntry[];
  status: TaskStatus;
  speakerRun?: string;
  bubble?: string;
};

type Flow = ReturnType<typeof researchFlow>;
const recordKinds: Partial<Record<Event["type"], PixelEntry["kind"]>> = {
  "turn.started": "activity",
  "agent.failed": "error",
  "tool.called": "tool",
  "tool.completed": "tool",
  "tool.failed": "error",
  "question.asked": "speech",
  "plan.updated": "speech",
  "turn.cancelled": "error",
  "turn.failed": "error",
};

function agentOutput(label: string, text = ""): Pick<PixelEntry, "label" | "kind" | "text"> {
  return { label, text, kind: text.trim() ? "speech" : "activity" };
}

function content(
  row: EventEnvelope,
  milestone?: ProgressRow,
): Pick<PixelEntry, "label" | "kind" | "text"> | undefined {
  const { event } = row;
  switch (event.type) {
    case "agent.started":
      return { label: "研究员开始工作", kind: "activity", text: "" };
    case "agent.completed":
      return agentOutput("研究员汇报", event.report);
    case "agent.capped":
      return agentOutput(`达到执行限制 · ${event.cap}`, event.report);
    case "turn.completed":
      return { label: "本轮研究结论", kind: "report", text: event.answer };
    default: {
      const kind = recordKinds[event.type];
      if (kind && milestone) return { label: milestone.title, text: milestone.detail, kind };
    }
  }
}

const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
const excerptLength = 32;

function boundedExcerpt(line: string, head: string) {
  // Keep the original decimal, grouped amount or ISO date intact when the budget lands inside it.
  for (const match of line.matchAll(
    /(?:人民币|[¥￥$])?\d+(?:[.,:/-]\d+)*(?:\s*(?:[万亿]?元|股|手|点|[%％]))?/gu,
  )) {
    if (match.index >= head.length) break;
    const end = match.index + match[0].length;
    if (end > head.length) {
      const beforeNumber = line.slice(0, match.index).trimEnd();
      return `${beforeNumber || match[0]}…`;
    }
  }
  return `${head.trimEnd()}…`;
}

function shortenLine(line: string, segments: string[]) {
  const head = segments.join("");
  const sentence = head.match(/^.*(?:[。！？；!?;]|\.(?=\s))[”’」』）)]*/u);
  if (sentence) return sentence[0];
  const clause = head.match(/^(.*)(?:[，、]|,(?=\s))/u);
  if (clause) return clause[1].trimEnd();
  return boundedExcerpt(line, segments.slice(0, -1).join(""));
}

/** An unchanged sentence or clause from the first paragraph, suitable for a speech bubble or reading preview. */
export function meetingExcerpt(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  const first = (lines.find((line) => line.trim() && !/^\s*(?:#{1,6}\s|\|)/.test(line)) ?? lines[0]).trim();
  const segments: string[] = [];
  for (const { segment } of graphemes.segment(first)) {
    if (segments.length === excerptLength) return shortenLine(first, segments);
    segments.push(segment);
  }
  return first;
}

function visibleStatus(node: NodeStatus, task: TaskStatus): PixelSeat["status"] {
  if (node !== "running" || activeTask(task)) return node;
  return task === "succeeded" ? "unconfirmed" : "interrupted";
}

function visibleTaskStatus(flow: Flow, taskStatus: TaskStatus): TaskStatus {
  if (taskStatus !== "running") return taskStatus;
  if (flow.ordered.some(({ event }) => event.type === "turn.cancelled")) return "cancelled";
  if (flow.ordered.some(({ event }) => event.type === "turn.failed")) return "failed";
  return flow.answer ? "succeeded" : "running";
}

/** The engine normally emits the main agent's report again as the turn answer. */
function transcriptText(event: Event, run: string | undefined, text: string, reports: Map<string, string>) {
  if (!run) return text;
  if (event.type === "agent.completed" || event.type === "agent.capped") reports.set(run, text);
  if (event.type === "turn.completed" && reports.get(run) === text) return "";
  return text;
}

function actorName(run: string | undefined, names: Map<string, string>) {
  if (!run) return "研究任务";
  return names.get(run) || run;
}

function meetingEntries(flow: Flow) {
  const actors = new Map(flow.agents.map((agent) => [agent.run, agent.title]));
  const milestones = new Map(flow.milestones.map((row) => [row.seq, row]));
  const entries: PixelEntry[] = [];
  const reports = new Map<string, string>();
  const main = flow.ordered.find(
    ({ event }) => event.type === "agent.started" && event.agent === "main",
  )?.run;
  for (const row of flow.ordered) {
    const { event, seq, ts } = row;
    const data = content(row, milestones.get(seq));
    if (!data) continue;
    const run = row.run ?? (event.type === "turn.completed" ? main : undefined);
    entries.push({
      seq,
      ts,
      run,
      actor: actorName(run, actors),
      ...data,
      text: transcriptText(event, run, data.text, reports),
      evidence: event.type === "tool.completed" ? event.evidence : undefined,
    });
  }
  return entries;
}

function currentSpeech(entry: PixelEntry | undefined, seats: PixelSeat[], answer?: string) {
  if (!entry?.run || !seats.some((seat) => seat.run === entry.run)) return {};
  const text = entry.kind === "report" ? answer : entry.kind === "speech" ? entry.text : undefined;
  if (!text?.trim()) return {};
  return { speakerRun: entry.run, bubble: meetingExcerpt(text) };
}

/** Project only the public events visible at the live or replay cursor. */
export function pixelMeeting(events: readonly EventEnvelope[], taskStatus: TaskStatus): PixelFrame {
  const flow = researchFlow(events);
  const status = visibleTaskStatus(flow, taskStatus);
  const seats = flow.agents.map((agent) => ({
    run: agent.run,
    label: agent.title,
    status: visibleStatus(agent.status, status),
  }));
  const entries = meetingEntries(flow);
  const speech =
    status === "failed" || status === "cancelled"
      ? {}
      : currentSpeech(entries.at(-1), seats, flow.answer?.answer);
  return { status, seats, entries, ...speech };
}

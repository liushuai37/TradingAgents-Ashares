import {
  ArrowRightOutlined,
  BookOutlined,
  FastForwardOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  StepBackwardOutlined,
  StepForwardOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EventEnvelope } from "../../src/contracts/events";
import { PixelOffice } from "./PixelOffice";
import { meetingExcerpt, type PixelEntry, pixelMeeting } from "./pixel-state";
import { follow, movePlayback, type Playback, type PlaybackAction, playbackIndex } from "./studio-playback";
import { activeTask, statusText, type Task, taskHref } from "./task-data";
import "./research-studio.css";

const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function RecordText({ text }: { text: string }) {
  if (!text) return null;
  if (text.length <= 150) return <p>{text}</p>;
  return (
    <details className="studio-long-text">
      <summary>
        {meetingExcerpt(text)} <span className="studio-expand">展开原文</span>
        <span className="studio-collapse">收起原文</span>
      </summary>
      <p>{text}</p>
    </details>
  );
}

function MeetingLog({
  entries,
  onEvidence,
  onSeek,
  reviewing,
}: {
  entries: PixelEntry[];
  onEvidence: (id: string) => void;
  onSeek: (index: number) => void;
  reviewing: boolean;
}) {
  const list = useRef<HTMLOListElement>(null);
  const atBottom = useRef(true);
  const latestSeq = entries.at(-1)?.seq;
  useLayoutEffect(() => {
    const el = list.current;
    if (latestSeq !== undefined && el && (atBottom.current || reviewing)) el.scrollTop = el.scrollHeight;
  }, [latestSeq, reviewing]);
  return (
    <aside className="studio-journal" aria-labelledby="studio-journal-title">
      <header>
        <h3 id="studio-journal-title">
          <BookOutlined aria-hidden="true" />
          议事记录
        </h3>
        <span>{entries.length} 条</span>
      </header>
      {entries.length ? (
        <ol
          ref={list}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: The journal scrolls independently and supports keyboard reading.
          tabIndex={0}
          aria-label="按时间排列的公开记录"
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 12;
          }}
        >
          {entries.map((entry, index) => {
            const evidence = entry.evidence;
            return (
              <li
                key={entry.seq}
                data-kind={entry.kind}
                aria-current={entry.seq === latestSeq ? "step" : undefined}
              >
                <div className="studio-byline">
                  <strong>{entry.actor}</strong>
                  <button
                    type="button"
                    className="studio-time"
                    title="回看此刻（上海时间）"
                    aria-label={`回看第 ${index + 1} 条记录`}
                    onClick={() => onSeek(index)}
                  >
                    <time dateTime={entry.ts}>{clock.format(new Date(entry.ts))}</time>
                  </button>
                </div>
                <div className="studio-entry-label">{entry.label}</div>
                <RecordText text={entry.text} />
                {evidence && (
                  <button type="button" className="studio-evidence" onClick={() => onEvidence(evidence)}>
                    查看证据 {evidence} <ArrowRightOutlined />
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="studio-empty">尚无公开记录。</p>
      )}
    </aside>
  );
}

function PlaybackControls({
  index,
  total,
  mode,
  running,
  move,
}: {
  index: number;
  total: number;
  mode: Playback["mode"];
  running: boolean;
  move: (action: PlaybackAction) => void;
}) {
  const canPlay = total > 1;
  return (
    <fieldset className="studio-transport" aria-label="议事记录回放">
      <div className="studio-buttons">
        <button
          type="button"
          className="studio-play"
          disabled={!canPlay}
          onClick={() => move({ type: "toggle" })}
        >
          {mode === "playing" ? (
            <>
              <PauseOutlined />
              暂停
            </>
          ) : (
            <>
              <PlayCircleOutlined />
              回放
            </>
          )}
        </button>
        <button
          type="button"
          title="上一条"
          aria-label="上一条记录"
          disabled={index <= 0}
          onClick={() => move({ type: "seek", index: index - 1 })}
        >
          <StepBackwardOutlined />
        </button>
        <button
          type="button"
          title="下一条"
          aria-label="下一条记录"
          disabled={index >= total - 1}
          onClick={() => move({ type: "seek", index: index + 1 })}
        >
          <StepForwardOutlined />
        </button>
      </div>
      <input
        type="range"
        aria-label="回看位置"
        min={1}
        max={Math.max(1, total)}
        value={Math.max(1, index + 1)}
        aria-valuetext={total ? `第 ${index + 1} 条，共 ${total} 条` : "暂无记录"}
        disabled={!canPlay}
        onChange={(e) => move({ type: "seek", index: Number(e.currentTarget.value) - 1 })}
      />
      <span className="studio-position">
        {index + 1} / {total}
      </span>
      {mode !== "follow" && (
        <button type="button" className="studio-follow" onClick={() => move({ type: "follow" })}>
          <FastForwardOutlined />
          {running ? "跟随现场" : "回到最后"}
        </button>
      )}
    </fieldset>
  );
}

export function ResearchStudio({
  task,
  events,
  reportReady,
  onEvidence,
}: {
  task: Task;
  events: EventEnvelope[];
  reportReady: boolean;
  onEvidence: (id: string) => void;
}) {
  const [cursor, setCursor] = useState<Playback>(follow);
  const latest = useMemo(() => pixelMeeting(events, task.status), [events, task.status]);
  const { entries } = latest;
  const latestEntries = useRef(entries);
  useEffect(() => {
    latestEntries.current = entries;
  }, [entries]);
  const index = playbackIndex(entries, cursor);
  function move(action: PlaybackAction) {
    setCursor((previous) => movePlayback(entries, previous, action));
  }
  const atLatest = index === entries.length - 1;
  const through = entries[index]?.seq;
  const frame = useMemo(() => {
    if (atLatest || through === undefined) return latest;
    return pixelMeeting(
      events.filter((envelope) => envelope.seq <= through),
      "running",
    );
  }, [atLatest, through, events, latest]);

  useEffect(() => {
    if (cursor.mode !== "playing") return;
    const timer = window.setTimeout(
      () => setCursor((previous) => movePlayback(latestEntries.current, previous, { type: "tick" })),
      1800,
    );
    return () => window.clearTimeout(timer);
  }, [cursor]);
  const running = activeTask(task.status);
  const label =
    cursor.mode !== "follow"
      ? "记录回放"
      : task.status === "running"
        ? "实时跟随"
        : task.status === "succeeded"
          ? "研究已完成"
          : task.status === "failed"
            ? "研究已中断"
            : statusText[task.status];
  return (
    <section className="studio-panel" aria-labelledby="studio-heading">
      <header className="studio-header">
        <h2 id="studio-heading">
          <TeamOutlined aria-hidden="true" />
          像素研究室
        </h2>
        <span className="studio-state" data-state={cursor.mode === "follow" ? task.status : "replay"}>
          {label}
        </span>
      </header>
      <div className="studio-layout">
        <div className="studio-room">
          <PixelOffice frame={frame} question={task.input.question} />
          <PlaybackControls
            index={index}
            total={entries.length}
            mode={cursor.mode}
            running={running}
            move={move}
          />
        </div>
        <MeetingLog
          entries={frame.entries}
          onEvidence={onEvidence}
          onSeek={(index) => move({ type: "seek", index })}
          reviewing={cursor.mode !== "follow"}
        />
      </div>
      {atLatest && task.error && (
        <p role="alert" className="error-note">
          {task.error}
        </p>
      )}
      {atLatest && reportReady && (
        <a className="studio-report" href={taskHref(task.id, "report")}>
          <BookOutlined />
          阅读研究报告 <ArrowRightOutlined />
        </a>
      )}
    </section>
  );
}

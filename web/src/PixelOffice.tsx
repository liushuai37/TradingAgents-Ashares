import type { CSSProperties } from "react";
import type { PixelFrame, PixelSeat } from "./pixel-state";
import "./pixel-office.css";

// Percent coordinates anchor each seated figure to the edge of the illustrated table.
const places = [
  [50, 55],
  [31, 55],
  [69, 55],
  [16, 69],
  [84, 69],
  [20, 91],
  [80, 91],
] as const;
const states: Record<PixelSeat["status"], string> = {
  running: "研究中",
  completed: "已完成",
  failed: "失败",
  capped: "达到限制",
  interrupted: "已中断",
  unconfirmed: "未记录结束",
};

function visibleSeats(seats: PixelFrame["seats"], speaker?: string) {
  const visible = seats.slice(0, places.length);
  const speakingIndex = seats.findIndex((seat) => seat.run === speaker);
  if (speakingIndex >= places.length) visible[places.length - 1] = seats[speakingIndex];
  return visible;
}

function seatPosition(index: number): CSSProperties {
  const [x, y] = places[index];
  return { "--seat-x": `${x}%`, "--seat-y": `${y}%` } as CSSProperties;
}

function Participant({
  seat,
  index,
  portrait,
  speech,
}: {
  seat: PixelSeat;
  index: number;
  portrait: number;
  speech?: string;
}) {
  return (
    <div
      className="pixel-place"
      style={seatPosition(index)}
      data-run={seat.run}
      data-speaking={speech ? "true" : undefined}
    >
      <div className="pixel-person" title={`${seat.label} · ${states[seat.status]}`}>
        <span className="pixel-chair" aria-hidden="true" />
        <span className="pixel-portrait" data-portrait={portrait % 4} aria-hidden="true" />
        <span className="pixel-name">{seat.label}</span>
      </div>
      {speech && (
        <p className="pixel-bubble">
          <span className="pixel-bubble-name">{seat.label}</span>
          <span className="pixel-bubble-text">{speech}</span>
        </p>
      )}
    </div>
  );
}

export function PixelOffice({ frame, question }: { frame: PixelFrame; question: string }) {
  const atTable = visibleSeats(frame.seats, frame.speakerRun);
  const noParticipants =
    frame.status === "queued" || frame.status === "running" ? "等待研究员入席" : "未记录参会者";
  return (
    <figure className="pixel-office" aria-label="研究员围桌议事">
      <div className="pixel-room">
        <div className="pixel-agenda">
          <span>研究议题</span>
          <strong>{question}</strong>
        </div>
        {atTable.map((seat, index) => (
          <Participant
            key={seat.run}
            seat={seat}
            index={index}
            portrait={frame.seats.indexOf(seat)}
            speech={seat.run === frame.speakerRun ? frame.bubble : undefined}
          />
        ))}
      </div>
      <figcaption className="pixel-roster">
        <details>
          <summary>
            {frame.seats.length ? `议题与席位 · ${frame.seats.length} 位参会` : noParticipants}
          </summary>
          <p>{question}</p>
          <ul>
            {frame.seats.map((seat) => (
              <li key={seat.run}>
                <span>{seat.label}</span>
                <small>{states[seat.status]}</small>
              </li>
            ))}
          </ul>
        </details>
      </figcaption>
    </figure>
  );
}

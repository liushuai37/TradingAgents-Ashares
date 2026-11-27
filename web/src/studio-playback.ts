type Records = ReadonlyArray<{ seq: number }>;
export type Playback = { mode: "follow" } | { mode: "paused" | "playing"; seq: number };
export type PlaybackAction = { type: "seek"; index: number } | { type: "tick" | "toggle" | "follow" };
export const follow: Playback = { mode: "follow" };

export function playbackIndex(records: Records, cursor: Playback) {
  if (cursor.mode === "follow") return records.length - 1;
  const index = records.findIndex((record) => record.seq === cursor.seq);
  return index < 0 ? records.length - 1 : index;
}

function togglePlayback(records: Records, cursor: Playback, current: number): Playback {
  if (cursor.mode === "playing") return { mode: "paused", seq: cursor.seq };
  const start = current === records.length - 1 ? 0 : current;
  return { mode: "playing", seq: records[start].seq };
}

export function movePlayback(records: Records, cursor: Playback, action: PlaybackAction): Playback {
  if (records.length < 2 || action.type === "follow") return follow;
  const last = records.length - 1;
  const current = playbackIndex(records, cursor);
  switch (action.type) {
    case "seek":
      return { mode: "paused", seq: records[Math.max(0, Math.min(last, action.index))].seq };
    case "toggle":
      return togglePlayback(records, cursor, current);
    case "tick":
      if (cursor.mode !== "playing") return cursor;
      return current + 1 >= last ? follow : { mode: "playing", seq: records[current + 1].seq };
  }
}

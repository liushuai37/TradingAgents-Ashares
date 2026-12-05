import { useState } from "react";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import type { PriceIdentity } from "./PriceObservation";
import { signalLabels } from "./automatic-signal-labels";

type Revision = {
  operation: "confirmed" | "withdrawn" | "revised";
  objectId: string;
  layer?: string;
  before: unknown;
  after: unknown;
};
type EventPage = {
  stateId: string;
  asOf: string;
  events: { day: string; changes: Revision[] }[];
  nextAfter: string | null;
};
export function ArchiveRevisions({
  statePath,
  identity,
  sector = false,
}: {
  statePath: string;
  identity: PriceIdentity;
  sector?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [pages, setPages] = useState([""]);
  const after = pages.at(-1) ?? "",
    q = new URLSearchParams({ asOf: identity.asOf, limit: "20" });
  if (after) q.set("after", after);
  const read = useMonitorSnapshot<EventPage>(open ? statePath + "/events?" + q : null, false),
    data = read.data;
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{sector ? "查看轮动信号与修订" : "查看本次回执带来的披露变更"}</summary>
      {open &&
        (read.error ? (
          <p role="alert">
            {read.error}{" "}
            <button type="button" onClick={read.refresh}>
              重试
            </button>
          </p>
        ) : !data ? (
          <p role="status">正在读取变更…</p>
        ) : data.stateId !== identity.stateId ||
          data.asOf !== identity.asOf ||
          !data.events.every((e) => e.day > after && e.day <= identity.asOf) ? (
          <p role="alert">变更清单与当前观察不一致。</p>
        ) : (
          <>
            {data.events.length ? (
              <ul>
                {data.events.map((e) => (
                  <li key={e.day}>
                    {e.day}
                    {e.changes.map((c) => (
                      <details key={c.objectId}>
                        <summary>
                          {
                            {
                              confirmed: sector ? "新信号" : "新披露",
                              withdrawn: "已撤回",
                              revised: "已修订",
                            }[c.operation]
                          }{" "}
                          · {sector && c.layer ? (signalLabels[c.layer] ?? c.layer) : c.objectId}
                        </summary>
                        {sector && (
                          <p>
                            事件编号 <code>{c.objectId}</code>
                          </p>
                        )}
                        <p>变更前</p>
                        <pre>{JSON.stringify(c.before, null, 2) ?? "未记录"}</pre>
                        <p>变更后</p>
                        <pre>{JSON.stringify(c.after, null, 2) ?? "未记录"}</pre>
                      </details>
                    ))}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{sector ? "截至该日，此观察没有轮动信号变更。" : "截至该观察日，本次回执没有披露变更。"}</p>
            )}
            {pages.length > 1 && (
              <button type="button" onClick={() => setPages(pages.slice(0, -1))}>
                上一页变更
              </button>
            )}
            {data.nextAfter && data.nextAfter > after && (
              <button type="button" onClick={() => setPages([...pages, data.nextAfter!])}>
                下一页变更
              </button>
            )}
          </>
        ))}
    </details>
  );
}

import { useState } from "react";
import { isCalendarDate } from "../../../src/contracts/dates";
import { momentText } from "../cockpit/cockpit-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import type { PriceIdentity } from "./PriceObservation";
import "./dragon.css";

type Amount = number | string | null;
type Seat = { exalter?: string | null; side: string | number; buy: Amount; sell: Amount; net_buy: Amount };
type Reason = {
  reason: string;
  buy: Amount;
  sell: Amount;
  net: Amount;
  buyLeader: string | null;
  seatBuyPct: Amount;
  sellLeader: string | null;
  seatSellPct: Amount;
  seats: Seat[];
};
type Day = {
  date: string;
  listed: boolean;
  streak: number | null;
  streakAtLeast: number;
  seatCoverage: "available" | "empty" | "unavailable" | "not_applicable";
  reasons: Reason[];
};
export type DragonSnapshot = PriceIdentity & {
  frameworkId: string;
  samplingPeriod: string;
  source: string;
  sourceRetrievedAt: string | null;
  availableAt: string;
  summary: { sessionCount: number; listedDays: number; lastListedDay: string | null; coverage: string };
  snapshot: { rows: Day[]; raw: unknown; sourceRef: unknown };
};
const seatStates: Record<Day["seatCoverage"], string> = {
  available: "已取得席位",
  empty: "席位接口返回零条",
  unavailable: "席位资料缺失",
  not_applicable: "当日未上榜",
};
const number = (a: Amount) =>
  a == null || (typeof a === "string" && !a.trim()) || !Number.isFinite(Number(a)) ? null : Number(a);
const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
function amount(a: Amount, suffix = " 元") {
  const x = number(a);
  return x === null ? "未提供" : fmt.format(x) + suffix;
}

function Concentration({ leader, pct, side }: { leader: string | null; pct: Amount; side: string }) {
  const v = number(pct);
  return (
    <div>
      <dt>{side}榜最大席位占比</dt>
      <dd>
        {v == null ? (
          "未知"
        ) : (
          <>
            {fmt.format(v)}% · {leader || "最大席位名称未确定"}
          </>
        )}
      </dd>
      {v != null && <meter aria-label={side + "榜最大席位占比"} min={0} max={100} value={v} />}
    </div>
  );
}

function ReasonDetail({ reason: r, coverage }: { reason: Reason; coverage: Day["seatCoverage"] }) {
  const max = Math.max(0, number(r.buy) ?? 0, number(r.sell) ?? 0);
  return (
    <section className="dragon-reason">
      <h4>{r.reason || "原因未披露"}</h4>
      <dl className="dragon-amounts">
        {(
          [
            ["榜单买入", r.buy],
            ["榜单卖出", r.sell],
          ] as const
        ).map(([label, raw]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <span className="dragon-track" aria-hidden="true">
                {number(raw) !== null && max > 0 && (
                  <i style={{ width: `${(100 * Math.max(0, Number(raw))) / max}%` }} />
                )}
              </span>
              <span>{amount(raw)}</span>
            </dd>
          </div>
        ))}
      </dl>
      <p>
        榜单净买入 <strong>{amount(r.net)}</strong>
      </p>
      {coverage === "available" && (
        <>
          <dl className="dragon-concentration">
            <Concentration side="买入" leader={r.buyLeader} pct={r.seatBuyPct} />
            <Concentration side="卖出" leader={r.sellLeader} pct={r.seatSellPct} />
          </dl>
          <small>占比按此上榜原因、同一侧榜单的已披露金额计算。</small>
          {r.seats.length ? (
            <details>
              <summary>该原因披露的席位（{r.seats.length}）</summary>
              <div className="collection-table-scroll">
                <table className="collection-table">
                  <thead>
                    <tr>
                      {["营业部或席位", "榜单一侧", "买入（元）", "卖出（元）", "净买入（元）"].map((h) => (
                        <th key={h} scope="col">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {r.seats.map((s, i) => (
                      <tr key={i}>
                        <th scope="row">{s.exalter || "未披露名称"}</th>
                        <td>
                          {String(s.side) === "0" ? "买入榜" : String(s.side) === "1" ? "卖出榜" : "未知"}
                        </td>
                        <td>{amount(s.buy, "")}</td>
                        <td>{amount(s.sell, "")}</td>
                        <td>{amount(s.net_buy, "")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : (
            <p>此原因未匹配到席位明细。</p>
          )}
        </>
      )}
    </section>
  );
}

export function DragonFacts({ value }: { value: DragonSnapshot }) {
  const { summary, snapshot } = value;
  const [day, selectDay] = useState("");
  const [rawOpen, setRawOpen] = useState(false);
  const row = snapshot.rows.find((r) => r.date === day) ?? snapshot.rows.at(-1);
  return (
    <div className="framework-details dragon-facts">
      <h3>{value.symbol} · 龙虎榜披露</h3>
      <dl className="framework-facts">
        <div>
          <dt>已核对开市日</dt>
          <dd>{summary.sessionCount} 日</dd>
        </div>
        <div>
          <dt>上榜交易日</dt>
          <dd>{summary.listedDays} 日</dd>
        </div>
        <div>
          <dt>最近上榜</dt>
          <dd>{summary.lastListedDay ?? "范围内未上榜"}</dd>
        </div>
      </dl>
      <p>
        来源 {value.source} · 上游取得 {momentText(value.sourceRetrievedAt)} · 研究可见{" "}
        {momentText(value.availableAt)}（上海时间）
      </p>
      <fieldset className="dragon-days">
        <legend>逐日披露</legend>
        {snapshot.rows.map((v) => (
          <button
            type="button"
            key={v.date}
            aria-pressed={v.date === row?.date}
            aria-label={v.date + (v.listed ? " 已上榜" : " 未上榜")}
            onClick={() => selectDay(v.date)}
          >
            <span>{v.date.slice(5)}</span>
            <small>{v.listed ? "已上榜" : "未上榜"}</small>
          </button>
        ))}
      </fieldset>
      {row && (
        <section className="dragon-day" aria-label={row.date + " 披露详情"}>
          <h4>
            {row.date} · {row.listed ? "已上榜" : "未上榜"}
          </h4>
          {row.listed ? (
            <>
              <p>
                连续上榜{" "}
                {row.streak == null
                  ? `至少 ${row.streakAtLeast} 个开市日，窗口前记录未知`
                  : `${row.streak} 个开市日`}{" "}
                · {seatStates[row.seatCoverage]}
              </p>
              {row.reasons.length > 1 && (
                <p>同日有 {row.reasons.length} 个上榜原因，金额和席位均按原因展示。</p>
              )}
              {row.reasons.map((r, i) => (
                <ReasonDetail key={r.reason + "-" + i} reason={r} coverage={row.seatCoverage} />
              ))}
            </>
          ) : (
            <p>榜单查询已完成，返回 0 条上榜记录。</p>
          )}
        </section>
      )}
      <details onToggle={(e) => setRawOpen(e.currentTarget.open)}>
        <summary>来源回执与冻结原文</summary>
        {rawOpen && (
          <>
            <p>
              规则 {value.ruleVersion} · 数据版本 <code>{value.dataVersion}</code>
            </p>
            <pre>{JSON.stringify({ sourceRef: snapshot.sourceRef, raw: snapshot.raw }, null, 2)}</pre>
          </>
        )}
      </details>
    </div>
  );
}

export function matchingDragon(value: DragonSnapshot, identity: PriceIdentity) {
  return (
    value.frameworkId === "dragon-tiger" &&
    value.samplingPeriod === "disclosure" &&
    Object.entries(identity).every(([key, v]) => value[key as keyof PriceIdentity] === v) &&
    !!value.summary &&
    Array.isArray(value.snapshot?.rows) &&
    value.snapshot.rows.every(
      (r) =>
        isCalendarDate(r.date) &&
        r.date <= identity.asOf &&
        Array.isArray(r.reasons) &&
        r.reasons.every((v) => Array.isArray(v.seats)),
    )
  );
}
type Revision = {
  operation: "confirmed" | "withdrawn" | "revised";
  objectId: string;
  before: unknown;
  after: unknown;
};
type EventPage = {
  stateId: string;
  asOf: string;
  events: { day: string; changes: Revision[] }[];
  nextAfter: string | null;
};
function DragonRevisions({ statePath, identity }: { statePath: string; identity: PriceIdentity }) {
  const [open, setOpen] = useState(false),
    [pages, setPages] = useState([""]);
  const after = pages.at(-1) ?? "",
    q = new URLSearchParams({ asOf: identity.asOf, limit: "20" });
  if (after) q.set("after", after);
  const read = useMonitorSnapshot<EventPage>(open ? statePath + "/events?" + q : null, false),
    data = read.data;
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看本次回执带来的披露变更</summary>
      {open &&
        (read.error ? (
          <p role="alert">
            {read.error} <button onClick={read.refresh}>重试</button>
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
                          {{ confirmed: "新披露", withdrawn: "已撤回", revised: "已修订" }[c.operation]} ·{" "}
                          {c.objectId}
                        </summary>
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
              <p>截至该观察日，本次回执没有披露变更。</p>
            )}
            {pages.length > 1 && <button onClick={() => setPages(pages.slice(0, -1))}>上一页变更</button>}
            {data.nextAfter && data.nextAfter > after && (
              <button onClick={() => setPages([...pages, data.nextAfter!])}>下一页变更</button>
            )}
          </>
        ))}
    </details>
  );
}
export function ReadDragonObservation({
  path,
  identity,
  statePath,
}: {
  path: string;
  identity: PriceIdentity;
  statePath?: string;
}) {
  const read = useMonitorSnapshot<DragonSnapshot>(path, false);
  if (read.error)
    return (
      <p role="alert">
        {read.error} <button onClick={read.refresh}>重试读取披露</button>
      </p>
    );
  if (!read.data) return <p role="status">正在读取龙虎榜披露…</p>;
  return matchingDragon(read.data, identity) ? (
    <>
      <DragonFacts key={path} value={read.data} />
      {statePath && <DragonRevisions key={path + "-events"} statePath={statePath} identity={identity} />}
    </>
  ) : (
    <p role="alert">龙虎榜资料与所选股票、版本或观察日不一致。</p>
  );
}

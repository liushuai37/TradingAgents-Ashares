import { type ReactNode, useId } from "react";
import { z } from "zod";
import type { MethodResult } from "../../src/methods/contract";
import type { MarketMethod } from "../../src/methods/market-observations";

type Signal = Pick<
  MethodResult["signals"][number],
  "label" | "date" | "confirmedAt" | "invalidation" | "evidenceIds"
>;
export function MethodTable({
  caption,
  headings,
  rows,
}: {
  caption: string;
  headings: string[];
  rows: ReactNode[][];
}) {
  const id = useId();
  if (!rows.length) return null;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can scroll wide evidence tables.
    <section className="method-table" aria-labelledby={id} tabIndex={0}>
      <table>
        <caption id={id}>{caption}</caption>
        <thead>
          <tr>
            {headings.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: snapshot rows are immutable and may repeat all values.
            <tr key={i}>
              {row.map((cell, j) =>
                j === 0 ? (
                  <th key={headings[j]} scope="row">
                    {cell}
                  </th>
                ) : (
                  <td key={headings[j]}>{cell}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
export function EvidenceLinks({ ids, open }: { ids: string[]; open?: (id: string) => void }) {
  return (
    <span className="evidence-inputs">
      {ids.map((id) =>
        open ? (
          <button key={id} type="button" className="workflow-evidence" onClick={() => open(id)}>
            {id}
          </button>
        ) : (
          <code key={id}>{id}</code>
        ),
      )}
    </span>
  );
}
export function SignalRows({ signals, open }: { signals: Signal[]; open?: (id: string) => void }) {
  return (
    <MethodTable
      caption="已确认的观察"
      headings={["观察", "发生日", "确认日", "失效条件", "来源"]}
      rows={signals.map((s) => [
        s.label,
        s.date,
        s.confirmedAt,
        s.invalidation,
        <EvidenceLinks key="sources" ids={s.evidenceIds} open={open} />,
      ])}
    />
  );
}
const seatReason = z.object({
  reason: z.string(),
  buy: z.number().nullable(),
  sell: z.number().nullable(),
  net: z.number().nullable(),
  seatBuyPct: z.number().nullable(),
  seatSellPct: z.number().nullable(),
  buyLeader: z.string().nullable(),
  sellLeader: z.string().nullable(),
});
const disclosure = z.object({
  date: z.string(),
  confirmedAt: z.string(),
  streak: z.number().nullable(),
  reasons: z.array(seatReason),
  followUp: z.array(
    z.object({ horizon: z.number(), date: z.string().nullable(), changePct: z.number().nullable() }),
  ),
});
const num = (n: number | null) =>
  n === null ? "未知" : n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
export function MethodReadout({
  result,
  onEvidence,
}: {
  result: MethodResult;
  onEvidence?: (id: string) => void;
}) {
  const disclosures =
    result.method === "dragon-tiger" ? z.array(disclosure).safeParse(result.details.events) : undefined;
  const facts = disclosures?.success ? disclosures.data : [];
  return (
    <section className="method-readout">
      <h3>{result.method === "chan-theory" ? "缠论结构" : "龙虎榜披露"} · 日线</h3>
      <p>{result.summary}</p>
      <p className="muted">
        规则 v{result.version} · 截至 {result.asOf}
        {result.method === "chan-theory" &&
          (result.version === "1.0.0" ? " · 历史 V1 报告存档" : " · 资料空间 02–07")}
      </p>
      {facts.length > 0 && (
        <>
          <MethodTable
            caption="披露原因与席位占比"
            headings={[
              "披露日",
              "确认日",
              "上榜原因",
              "买入额（元）",
              "卖出额（元）",
              "净额（元）",
              "最大买方席位",
              "买方占比（%）",
              "最大卖方席位",
              "卖方占比（%）",
              "连续上榜日",
            ]}
            rows={facts.flatMap((e) =>
              e.reasons.map((r) => [
                e.date,
                e.confirmedAt,
                r.reason,
                num(r.buy),
                num(r.sell),
                num(r.net),
                r.buyLeader ?? "未确定",
                num(r.seatBuyPct),
                r.sellLeader ?? "未确定",
                num(r.seatSellPct),
                num(e.streak),
              ]),
            )}
          />
          <MethodTable
            caption="截至研究日可见的后续表现"
            headings={["披露日", "交易日间隔", "观察日", "收盘涨跌幅"]}
            rows={facts.flatMap((e) =>
              e.followUp.map((f) => [
                e.date,
                f.horizon,
                f.date ?? "暂无",
                f.changePct === null ? "暂无" : num(f.changePct) + "%",
              ]),
            )}
          />
        </>
      )}
      <SignalRows signals={result.signals} open={onEvidence} />
      {result.notes.length > 0 && (
        <ul>
          {result.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function MarketMethodReadout({
  result,
  onEvidence,
}: {
  result: MarketMethod;
  onEvidence?: (id: string) => void;
}) {
  return (
    <section className="method-readout">
      <h3>逐日专项研究</h3>
      <p>{result.summary}</p>
      <p className="muted">
        规则 v{result.version} · 截至 {result.asOf} · {result.coverage}
      </p>
      <MethodTable
        caption="研究区间的逐日观察"
        headings={["日期", "观察", "测量值", "依据"]}
        rows={result.observations.map((o) => [
          o.date,
          o.label,
          o.value === null ? "缺失" : num(o.value) + o.unit,
          o.detail,
        ])}
      />
      <SignalRows signals={result.signals} open={onEvidence} />
    </section>
  );
}

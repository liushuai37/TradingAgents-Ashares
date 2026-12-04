import { type ChanLayer, statusLabel } from "./chanlun-layers";

export function ChanObject({
  item,
  data,
  select,
}: {
  item: ChanLayer;
  data: {
    chart_layers?: ChanLayer[];
    rule_references?: Record<string, { title: string; source: string; lessons: string }>;
  };
  select?: (id: string) => void;
}) {
  const related = new Map(data.chart_layers?.map((l) => [l.id, l]));
  const links = (ids: string[]) =>
    ids.map((id) =>
      select && related.has(id) ? (
        <button key={id} type="button" onClick={() => select(id)}>
          {related.get(id)?.label} · {related.get(id)?.endpointAt}
        </button>
      ) : (
        <span key={id}> {id} </span>
      ),
    );
  const descriptions: Record<string, string> = {
    three_overlap: "前三笔有重叠",
    extending: "线段延伸中",
    await_reverse_fractal: "等待反向特征分型",
    reverse_fractal: "反向特征分型已确认",
    overlap_fractal: "无缺口特征分型",
    boundary_breached: "前次分界已被突破",
    segment_seed: "三个已完成线段",
    completed_move_seed: "三个已完成次级走势",
    active: "延伸中",
    await_retest: "等待回试",
    closed: "已完成离开及回试",
  };
  const fields: Record<string, string> = {
    zd: "核心下界",
    zg: "核心上界",
    dd: "外围最低",
    gg: "外围最高",
    boundary_case: "分界情形",
    area_ratio: "MACD 面积比",
    reference_area: "对照段面积",
    terminal_area: "末段面积",
    seed_type: "构造依据",
    reason: "判定说明",
    phase: "阶段",
  };
  return (
    <div className="chan-proof">
      <strong>
        {item.label} · {statusLabel(item.status)} · 结构级别 {item.level}
      </strong>
      <p>
        端点 {item.endpointAt} · 可见 {item.availableAt ?? "—"} · 确认 {item.confirmedAt ?? "待确认"} ·
        当前修订 {item.revisionAvailableAt ?? "—"}
      </p>
      <p>
        {item.points.map((p) => `${p.date} / ${p.price}`).join(" → ")}{" "}
        {Object.entries(item.basis)
          .filter(([k]) => k in fields)
          .map(([k, v]) => `${fields[k]} ${descriptions[v] ?? v}`)
          .join(" · ")}
      </p>
      {item.invalidation && <p>失效条件 · {item.invalidation}</p>}
      <p>
        依据 ·{" "}
        {item.ruleIds
          .map((id) => {
            const rule = data.rule_references?.[id];
            return rule
              ? id +
                  " " +
                  rule.title +
                  "（资料 " +
                  rule.source +
                  (rule.lessons ? `，原课 ${rule.lessons}` : "") +
                  "）"
              : id;
          })
          .join("、")}
      </p>
      <p>上游结构 · {item.parentIds.length ? links(item.parentIds) : "原始行情"}</p>
      {item.nestedIds.length > 0 && <p>区间套的低级别证据 · {links(item.nestedIds)}</p>}
      <details>
        <summary>
          原始证据（{item.evidenceIds.length}） · 修订 {item.revision}
        </summary>
        {item.evidenceIds.join("、")}
      </details>
    </div>
  );
}

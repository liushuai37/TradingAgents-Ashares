import type { MethodResult } from "../../src/methods/contract";
import { EvidenceLinks, MethodTable } from "./MethodReadout";
import type { Study } from "./method-overlays";

export type LayerKind = MethodResult["overlays"][number]["kind"];
export const kindLabels = { point: "标记", line: "线段", zone: "区间" } as const;
export function StudyLayers({
  study,
  hidden,
  toggle,
  enabled,
  open,
  focus,
}: {
  study: Study;
  hidden: LayerKind[];
  toggle: (kind: LayerKind) => void;
  enabled: boolean;
  open?: (id: string) => void;
  focus: (date: string) => void;
}) {
  const layers = study.result.overlays;
  const kinds = [...new Set(layers.map((layer) => layer.kind))];
  return (
    <section className="study-layers">
      <div className="study-title">
        <h3>专项图层</h3>
        <EvidenceLinks ids={[study.evidence]} open={open} />
      </div>
      {!layers.length ? (
        <p className="muted">按截止日规则尚无可绘制结构。</p>
      ) : (
        <>
          {enabled ? (
            <fieldset>
              <legend>显示图层</legend>
              {kinds.map((k) => (
                <label key={k}>
                  <input type="checkbox" checked={!hidden.includes(k)} onChange={() => toggle(k)} />
                  {kindLabels[k]}（{layers.filter((l) => l.kind === k).length}）
                </label>
              ))}
            </fieldset>
          ) : (
            <p className="muted">切回原始价格口径的日线 K 线可查看图层。</p>
          )}
          <details>
            <summary>图层明细与确认日期（{layers.length}）</summary>
            <MethodTable
              caption="按规则记录的图层"
              headings={["图层", "价格锚点", "确认日", "依据", "定位"]}
              rows={layers.map((l) => [
                l.label,
                l.points.map((p) => p.date + " · " + p.price).join(" / "),
                l.confirmedAt,
                <EvidenceLinks key="sources" ids={l.evidenceIds} open={open} />,
                <button
                  key="locate"
                  type="button"
                  disabled={!enabled || hidden.includes(l.kind)}
                  aria-label={`定位 ${l.label} ${l.confirmedAt}`}
                  onClick={() => focus(l.points[0]!.date)}
                >
                  定位
                </button>,
              ])}
            />
          </details>
        </>
      )}
    </section>
  );
}

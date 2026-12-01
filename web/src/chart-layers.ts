import type { Chart, Indicator, OverlayCreate, OverlayTemplate } from "klinecharts";

export function indicatorReading(indicator: Pick<Indicator, "name" | "result" | "calcParams">) {
  const last = indicator.result.at(-1);
  const values = last && typeof last === "object" ? Object.entries(last) : [];
  const numbers = values.flatMap(([key, v]) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return [];
    // KLineChart stores variable-period outputs under ma1/rsi1, ma2/rsi2, etc.
    const indexed = /^(ma|rsi)(\d+)$/i.exec(key);
    const label = indexed ? indicator.name + indicator.calcParams[Number(indexed[2]) - 1] : key.toUpperCase();
    return [`${label} ${v.toFixed(2)}`];
  });
  return `${indicator.name} · ${numbers.length ? numbers.join(" / ") : "样本不足"}`;
}

export const layerNames = { note: "文字标记", segment: "趋势线", rectangle: "价格区间" };
export type Kind = keyof typeof layerNames;
export type Anchor = { date: string; price: number };
export type Layer = { id: string; type: Kind; label: string; points: Anchor[]; visible: boolean };
export type ChartView = {
  revision: number;
  main: "none" | "MA" | "BOLL";
  oscillator: "none" | "MACD" | "RSI";
  volume: boolean;
  layers: Layer[];
};
export const defaultView: ChartView = {
  revision: 0,
  main: "none",
  oscillator: "none",
  volume: true,
  layers: [],
};
export const overlays = {
  note: "simpleAnnotation",
  segment: "segment",
  rectangle: "researchPriceRange",
} as const;
export const shanghaiDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const rectangle: OverlayTemplate = {
  name: overlays.rectangle,
  totalStep: 3,
  needDefaultPointFigure: true,
  createPointFigures: ({ coordinates, chart, overlay }) => {
    const [a, b] = coordinates;
    if (!a || !b) return [];
    return {
      type: "rect",
      attrs: {
        x: Math.min(a.x, b.x) - (a.x === b.x ? chart.getBarSpace().gapBar / 2 : 0),
        y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x) || chart.getBarSpace().gapBar,
        height: Math.max(1, Math.abs(a.y - b.y)),
      },
      styles: {
        style: "stroke_fill",
        color: "rgba(72,116,137,.14)",
        borderColor: "#4b7889",
        borderSize: 1,
        ...overlay.styles?.rect,
      },
    };
  },
};

export const studyMarker: OverlayTemplate = {
  name: "researchStudyMarker",
  totalStep: 2,
  createPointFigures: ({ coordinates: [point], bounding, overlay }) => {
    if (!point || point.x < 0 || point.x > bounding.width || point.y < 0 || point.y > bounding.height)
      return [];
    const tag = overlay.extendData;
    const text =
      typeof tag === "object" && tag !== null && "label" in tag ? String(tag.label) : String(tag ?? "");
    const size = 12;
    const padding = 3;
    const halfWidth = Math.min(bounding.width / 2, (text.length * size) / 2 + padding);
    const labelX = Math.max(halfWidth, Math.min(bounding.width - halfWidth, point.x));
    const offset = 16;
    const room = offset + size + 2 * padding;
    const preferBelow = typeof tag === "object" && tag !== null && "below" in tag && tag.below === true;
    const above = point.y >= room && (!preferBelow || point.y + room >= bounding.height);
    const labelY = point.y + (above ? -offset : offset);
    return [
      { type: "line", attrs: { coordinates: [point, { x: labelX, y: labelY }] } },
      { type: "circle", attrs: { x: point.x, y: point.y, r: 3 } },
      {
        type: "text",
        attrs: { x: labelX, y: labelY, text, align: "center", baseline: above ? "bottom" : "top" },
        styles: {
          size,
          paddingLeft: padding,
          paddingRight: padding,
          paddingTop: padding,
          paddingBottom: padding,
        },
      },
    ];
  },
};

export function savedOverlay(layer: Layer): OverlayCreate {
  return {
    name: overlays[layer.type],
    id: layer.id,
    groupId: "saved-notes",
    lock: true,
    extendData: layer.label,
    points: layer.points.map((p) => ({ timestamp: Date.parse(`${p.date}T00:00:00+08:00`), value: p.price })),
  };
}
export function plotLayers(chart: Chart, view: ChartView) {
  for (const layer of view.layers) if (layer.visible) chart.createOverlay(savedOverlay(layer));
  if (view.main !== "none")
    chart.createIndicator(
      { name: view.main, paneId: "candle_pane", calcParams: view.main === "MA" ? [5, 10, 20] : [20, 2] },
      true,
    );
  if (view.oscillator !== "none") {
    chart.createIndicator({
      name: view.oscillator,
      paneId: "study",
      calcParams: view.oscillator === "MACD" ? [12, 26, 9] : [6, 12, 24],
    });
    chart.setPaneOptions({ id: "study", height: 70, minHeight: 48, dragEnabled: false });
  }
}

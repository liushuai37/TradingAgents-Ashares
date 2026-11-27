import type { KLineData } from "klinecharts";
import { useId, useState } from "react";
import { type Anchor, type ChartView, type Kind, type Layer, layerNames, shanghaiDate } from "./chart-layers";

type Props = {
  data: KLineData[];
  view: ChartView;
  disabled: boolean;
  onChange: (next: ChartView) => void;
  onDraw: (type: Kind, label: string) => void;
  onCancel: () => void;
  drawing: boolean;
  persistent: boolean;
};
function AnchorFields({ data, id, title }: { data: KLineData[]; id: string; title: string }) {
  const last = data.at(-1);
  const [price, setPrice] = useState(String(last?.close ?? ""));
  return (
    <fieldset className="layer-anchor">
      <legend>{title}</legend>
      <label htmlFor={`${id}day`}>日期</label>
      <select
        id={`${id}day`}
        name={`${id}day`}
        defaultValue={last?.timestamp}
        onChange={(e) => {
          const bar = data.find((b) => b.timestamp === Number(e.target.value));
          if (bar) setPrice(String(bar.close));
        }}
      >
        {data.map((b) => (
          <option key={b.timestamp} value={b.timestamp}>
            {shanghaiDate.format(b.timestamp)}
          </option>
        ))}
      </select>
      <label htmlFor={`${id}price`}>价格</label>
      <input
        id={`${id}price`}
        name={`${id}price`}
        type="number"
        step="any"
        min="0.00000001"
        required
        value={price}
        onChange={(e) => setPrice(e.target.value)}
      />
    </fieldset>
  );
}
export function ChartControls({
  data,
  view,
  disabled,
  onChange,
  onDraw,
  onCancel,
  drawing,
  persistent,
}: Props) {
  const id = useId();
  const [type, setType] = useState<Kind>("note");
  const [label, setLabel] = useState("");
  const layerLabel = label.trim() || layerNames[type];
  const full = view.layers.length >= 40;
  const changeLayer = (id: string, map: (l: Layer) => Layer[]) =>
    onChange({ ...view, layers: view.layers.flatMap((l) => (l.id === id ? map(l) : [l])) });
  return (
    <details className="chart-controls">
      <summary>
        指标与图层 <span>{view.layers.length} 个标注</span>
      </summary>
      <fieldset disabled={disabled || drawing}>
        <legend>技术指标</legend>
        <label htmlFor={`${id}main`}>主图</label>
        <select
          id={`${id}main`}
          value={view.main}
          onChange={(e) => onChange({ ...view, main: e.target.value as ChartView["main"] })}
        >
          <option value="none">仅 K 线</option>
          <option value="MA">均线 MA（5 / 10 / 20）</option>
          <option value="BOLL">布林带 BOLL（20, 2）</option>
        </select>
        <label htmlFor={`${id}sub`}>副图</label>
        <select
          id={`${id}sub`}
          value={view.oscillator}
          onChange={(e) => onChange({ ...view, oscillator: e.target.value as ChartView["oscillator"] })}
        >
          <option value="none">关闭</option>
          <option value="MACD">MACD（12, 26, 9）</option>
          <option value="RSI">RSI（6 / 12 / 24）</option>
        </select>
        <label htmlFor={`${id}vol`}>
          <input
            id={`${id}vol`}
            type="checkbox"
            checked={view.volume}
            onChange={(e) => onChange({ ...view, volume: e.target.checked })}
          />{" "}
          成交量
        </label>
      </fieldset>
      <p className="ev-note">
        指标按当前周期、价格口径和快照内完整 K 线计算。
        {persistent ? "图层随本研究证据保存。" : "当前查询的标注仅在此视图保留。"}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const point = (prefix: string): Anchor => ({
            date: shanghaiDate.format(Number(form.get(`${prefix}day`))),
            price: Number(form.get(`${prefix}price`)),
          });
          const points = type === "note" ? [point(`${id}a`)] : [point(`${id}a`), point(`${id}b`)];
          onChange({
            ...view,
            layers: [
              ...view.layers,
              { id: crypto.randomUUID(), type, label: layerLabel, points, visible: true },
            ],
          });
        }}
      >
        <fieldset disabled={disabled || full || drawing}>
          <legend>新增标注</legend>
          <label htmlFor={`${id}type`}>形状</label>
          <select id={`${id}type`} value={type} onChange={(e) => setType(e.target.value as Kind)}>
            {Object.entries(layerNames).map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}label`}>标注名称</label>
          <input
            id={`${id}label`}
            maxLength={80}
            placeholder={layerNames[type]}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button type="button" onClick={() => onDraw(type, layerLabel)}>
            在图上绘制
          </button>
          <details className="layer-coords">
            <summary>输入日期和价格</summary>
            <AnchorFields data={data} id={`${id}a`} title="起点" />
            {type !== "note" && <AnchorFields data={data} id={`${id}b`} title="终点" />}
            <button type="submit">添加标注</button>
          </details>
        </fieldset>
      </form>
      {drawing && (
        <p role="status">
          请在 K 线图上选择{type === "note" ? "一个" : "两个"}锚点。{" "}
          <button type="button" onClick={onCancel}>
            取消绘制
          </button>
        </p>
      )}
      {full && <p>本图已保存 40 个标注。</p>}
      {view.layers.length > 0 && (
        <ul className="layer-list">
          {view.layers.map((layer) => (
            <li key={layer.id}>
              <label>
                <input
                  type="checkbox"
                  checked={layer.visible}
                  disabled={disabled || drawing}
                  onChange={() => changeLayer(layer.id, (l) => [{ ...l, visible: !l.visible }])}
                />{" "}
                {layer.label}
              </label>
              <span>
                {layerNames[layer.type]} · {layer.points.map((p) => `${p.date} @ ${p.price}`).join(" → ")}
              </span>
              <button
                type="button"
                disabled={disabled || drawing}
                aria-label={`删除${layer.label}`}
                onClick={() => changeLayer(layer.id, () => [])}
              >
                删除
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

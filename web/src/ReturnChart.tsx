import { useEffect, useRef, useState } from "react";
import type { Bar, relativeCloses } from "./evidence-bars";

export function ReturnChart({
  bars,
  performance,
}: {
  bars: Bar[];
  performance: ReturnType<typeof relativeCloses>;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  const { base, changes } = performance;
  useEffect(() => {
    const element = node.current;
    if (!element || !base?.close) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    setError(false);
    import("./return-line")
      .then(({ mountReturnLine }) => {
        if (!cancelled)
          cleanup = mountReturnLine(
            element,
            bars.map((bar) => bar.date),
            changes,
          );
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [bars, base, changes]);
  if (!base) return <p className="ev-note">区间内缺少有效收盘价，无法计算涨跌幅。</p>;
  if (base.close === 0) return <p className="ev-note">基准日 {base.date} 收盘价为零，无法计算涨跌幅。</p>;
  const missing = changes.filter((change) => change === null).length;
  return (
    <>
      <div
        ref={node}
        className="ev-chart"
        hidden={error}
        role="img"
        aria-label="各交易日收盘价相对基准日的涨跌幅，数值见下方数据明细"
      />
      {error && (
        <p className="ev-note" role="status">
          无法绘制曲线，可展开数据明细查看涨跌幅。
        </p>
      )}
      <div className="ev-axis-note">
        <span>
          基准 {base.date} · 收盘 {base.close}
        </span>
        <span>
          有效收盘区间 {base.date} 至 {performance.last?.date}
        </span>
      </div>
      {missing > 0 && <p className="ev-note">有 {missing} 个交易日收盘价缺失，曲线在对应日期断开。</p>}
    </>
  );
}

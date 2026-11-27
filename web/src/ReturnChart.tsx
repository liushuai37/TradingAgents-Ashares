import { useEffect, useMemo, useRef, useState } from "react";
import type { Bar, relativeCloses } from "./evidence-bars";
import type { TrendSeries } from "./return-line";

export function ReturnChart({
  bars,
  performance,
}: {
  bars: Bar[];
  performance: ReturnType<typeof relativeCloses>;
}) {
  const dates = useMemo(() => bars.map((bar) => bar.date), [bars]);
  const { base, changes } = performance;
  if (!base) return <p className="ev-note">区间内缺少有效收盘价，无法计算涨跌幅。</p>;
  if (base.close === 0) return <p className="ev-note">基准日 {base.date} 收盘价为零，无法计算涨跌幅。</p>;
  const missing = changes.filter((change) => change === null).length;
  return (
    <>
      <TrendChart dates={dates} values={changes} label="区间涨跌幅" percentage />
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

export function TrendChart({
  dates,
  values,
  label,
  percentage = false,
}: {
  dates: string[];
  values: (number | null)[];
  label: string;
  percentage?: boolean;
}) {
  const series = useMemo(() => [{ label, values, color: "#386d51" }], [label, values]);
  return <TrendLines dates={dates} series={series} label={label} percentage={percentage} />;
}

export function TrendLines({
  dates,
  series,
  label,
  percentage = false,
}: {
  dates: string[];
  series: TrendSeries[];
  label: string;
  percentage?: boolean;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const element = node.current;
    if (!element) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    setError(false);
    import("./return-line")
      .then(({ mountTrendLines }) => {
        if (!cancelled) cleanup = mountTrendLines(element, dates, series, percentage);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [dates, series, percentage]);
  return (
    <>
      <div
        ref={node}
        className="ev-chart"
        hidden={error}
        role="img"
        aria-label={`${label}走势，数值见下方数据明细`}
      />
      {error && (
        <p className="ev-note" role="status">
          无法绘制曲线，请查看下方数据明细。
        </p>
      )}
    </>
  );
}

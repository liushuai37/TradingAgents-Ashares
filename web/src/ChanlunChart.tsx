import type { KLineData } from "klinecharts";
import { useMemo, useState } from "react";
import { CandleChart } from "./CandleChart";
import { ChanlunReadout, ChanObject, useChanlunSnapshot } from "./ChanlunEvidence";
import { ChanRangeCompare } from "./ChanRangeCompare";
import { type ChanGroup, chanOverlay, groupLabels, layerGroups } from "./chanlun-layers";
import { shanghaiDate } from "./chart-layers";

export function ChanlunChart({
  taskId,
  evidence,
  symbol,
  asOf,
  candles,
  archived,
  readoutOpen = false,
}: {
  taskId: string;
  evidence: string;
  symbol: string;
  asOf: string;
  candles: KLineData[];
  archived?: boolean;
  readoutOpen?: boolean;
}) {
  const { data, error, path, retry } = useChanlunSnapshot(taskId, evidence, symbol, asOf);
  const [hidden, setHidden] = useState<ChanGroup[]>(["merged_bars", "moves"]);
  const [candidates, setCandidates] = useState(true);
  const [selected, setSelected] = useState("");
  const [details, setDetails] = useState(readoutOpen);
  const [focus, setFocus] = useState<{ date: string }>();
  const visible = useMemo(
    () =>
      data?.chart_layers
        ?.filter(
          (l) =>
            l.points.length > 0 &&
            !hidden.includes(l.group) &&
            l.status !== "unknown" &&
            (candidates || l.status === "confirmed"),
        )
        .map((l) => ({ overlay: chanOverlay(l), evidence: l.id })) ?? [],
    [data, hidden, candidates],
  );
  const dates = useMemo(() => candles.map((bar) => shanghaiDate.format(bar.timestamp)), [candles]);
  const picked = data?.chart_layers?.find((l) => l.id === selected);
  return (
    <section className="chan-analysis" aria-label="缠论分析图">
      <header className="chan-analysis-heading">
        <h3>缠论分析图</h3>
        <span>
          {symbol} · 日线 · 截至 {asOf}
        </span>
      </header>
      <ChanRangeCompare taskId={taskId} evidence={evidence} symbol={symbol} asOf={asOf} dates={dates}>
        <section className="study-layers" aria-label="缠论专项图层">
          <div className="study-title">
            <h4>专项图层</h4>
            <span>{data?.rule_version}</span>
          </div>
          {archived && <p className="ev-note">此图按资料空间规则重算。原报告保留生成时的 V1 结论。</p>}
          {error ? (
            <p role="alert">
              {error}{" "}
              <button type="button" onClick={retry}>
                重试
              </button>
            </p>
          ) : !data ? (
            <p role="status">正在读取当日可见的缠论结构…</p>
          ) : (
            <fieldset>
              <legend>显示图层</legend>
              {layerGroups
                .filter((g) => g !== "relations")
                .map((g) => {
                  const count =
                    data.chart_layers?.filter(
                      (l) =>
                        l.group === g &&
                        l.points.length &&
                        l.status !== "unknown" &&
                        (candidates || l.status === "confirmed"),
                    ).length ?? 0;
                  return (
                    <label key={g}>
                      <input
                        type="checkbox"
                        checked={!hidden.includes(g)}
                        disabled={!count}
                        onChange={() =>
                          setHidden((old) => (old.includes(g) ? old.filter((k) => k !== g) : [...old, g]))
                        }
                      />
                      {groupLabels[g]}（{count}）
                    </label>
                  );
                })}
              <label>
                <input
                  type="checkbox"
                  checked={candidates}
                  onChange={(e) => setCandidates(e.target.checked)}
                />
                显示候选
              </label>
            </fieldset>
          )}
          {picked && data && <ChanObject data={data} item={picked} select={setSelected} />}
        </section>
        <CandleChart
          data={candles}
          period="day"
          symbol={symbol}
          showControls={false}
          ariaLabel={`${symbol} 日线缠论结构`}
          studyLayers={visible}
          onStudyEvidence={setSelected}
          focusRequest={focus}
        />
        <details
          open={details}
          className="ev-details chanlun-evidence"
          onToggle={(e) => setDetails(e.currentTarget.open)}
        >
          <summary>缠论计算核对</summary>
          {details && data && (
            <ChanlunReadout data={data} path={path} locate={(date) => setFocus({ date })} />
          )}
        </details>
      </ChanRangeCompare>
    </section>
  );
}

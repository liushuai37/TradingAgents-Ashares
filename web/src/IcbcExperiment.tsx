import { MethodTable } from "./MethodReadout";
import "./breadth.css";
import "./workflows.css";

const reportDirectory =
  "https://github.com/liushuai37/TradingAgents-Ashares/blob/91226c4e5a103a93847a4c5e6d369cad17f0a8ba/docs";

// Published end-of-period counts from docs/icbc-experiment.md at the commit above.
const baselineRows = [
  ["A · 上市日", "2006-10-27", "4,863", 217, 2, 4],
  ["B", "2010-01-04", "4,094", 173, 2, 4],
  ["C", "2015-01-05", "2,895", 130, 2, 3],
  ["D", "2020-01-02", "1,676", 76, 2, 1],
  ["E", "2025-01-02", "464", 17, 2, 1],
];

export function IcbcExperiment() {
  return (
    <section className="paper monitor-panel breadth-result" aria-label="工商银行上市以来的缠论结构实验">
      <header className="breadth-heading">
        <div>
          <h2>工商银行上市以来的缠论结构</h2>
          <p>601398.SH · 2006-10-27 至 2026-12-02 · 固定后复权日线</p>
        </div>
      </header>
      <dl className="breadth-latest">
        <div>
          <dt>上市以来日线</dt>
          <dd>4,863 根</dd>
        </div>
        <div>
          <dt>已确认笔</dt>
          <dd>217 笔</dd>
        </div>
        <div>
          <dt>已确认线段</dt>
          <dd>0 段</dd>
        </div>
      </dl>
      <p>
        从上市日开始逐日回放，截至观察末日还有 2 笔在形成，4 个候选线段的边界待裁决。
        五组起点均未形成由已确认线段构造的 L1 中枢。打开行情回放可查看由已确认笔构造的笔级中枢与候选走势。
      </p>
      <details>
        <summary>比较五个计算起点</summary>
        <MethodTable
          caption="各组使用同一份行情，观察截止日均为 2026-12-02"
          headings={["组别", "计算首日", "日线根数", "已确认笔", "形成中笔", "待裁决段"]}
          rows={baselineRows}
        />
        <p>
          在共同覆盖的区间内，2025 年组的 19 笔与上市日组逐笔匹配。2020 年组早期出现差异， 从 2020-03-27
          起连续 76 笔匹配。
        </p>
      </details>
      <details>
        <summary>行情来源与回放口径</summary>
        <ul>
          <li>行情取自 Tushare 兼容服务。4,885 个上交所开市日中，4,863 日有报价，另有 22 个全天停牌日。</li>
          <li>有 3 天同时存在成交和供应商停牌标记，实验保留了这 3 天的实际报价。</li>
          <li>
            报告对应的行情快照为{" "}
            <code className="monitor-digest">
              63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27
            </code>
            。
          </li>
          <li>
            后复权价格取当日原价乘当日复权因子。实验使用 <code>chan-l0-strict/1</code> 规则，
            每次只读取观察日及以前的 K 线。各观察日共用 2026-12-03 采集的同一份快照。
          </li>
        </ul>
      </details>
      <p>
        <a href={`${reportDirectory}/icbc-experiment.md`}>完整实验报告</a>
        {" · "}
        <a href={`${reportDirectory}/market-research-data.md`}>数据采集与校验记录</a>
      </p>
    </section>
  );
}

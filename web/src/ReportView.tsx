/** biome-ignore-all lint/suspicious/noArrayIndexKey: A completed report is immutable; native parts and cells have fixed positions and can contain identical text. */
import { createContext, Fragment, type ReactNode, useContext, useMemo, useState } from "react";
import type { Part, Run } from "../../src/cli/report/layout";
import type { Report } from "../../src/cli/report/report";
import type { Source } from "../../src/contracts/citations";
import { CandleChart } from "./CandleChart";
import { ChanlunChart } from "./ChanlunChart";
import { candlesFor, type EvidenceSeries } from "./evidence-bars";

const Citations = createContext<{ sources: Source[]; open: (id: string) => void } | null>(null);

function Citation({ text }: { text: string }) {
  const links = useContext(Citations);
  if (!links) return <span className="cite">{text}</span>;
  return (
    <span className="citation-group">
      {(text.match(/\d+/g) ?? []).map((n) => {
        const source = links.sources.find((s) => s.n === Number(n));
        return source ? (
          <button
            key={n}
            type="button"
            className="cite"
            title={source.label}
            aria-label={`查看引用 ${n} 的证据`}
            onClick={() => links.open(source.id)}
          >
            [{n}]
          </button>
        ) : (
          <span key={n} className="cite">
            [{n}]
          </span>
        );
      })}
    </span>
  );
}

function Runs({ runs }: { runs: Run[] }) {
  return runs.map((run, index) => {
    let content: ReactNode = run.text;
    if (run.code) content = <code>{content}</code>;
    if (run.bold) content = <strong>{content}</strong>;
    if (run.italic) content = <em>{content}</em>;
    if (run.cite) content = <Citation text={run.text} />;
    if (!run.cite && run.link && /^https?:\/\//i.test(run.link)) {
      content = (
        <a href={run.link} target="_blank" rel="noreferrer">
          {content}
        </a>
      );
    }
    return <Fragment key={index}>{content}</Fragment>;
  });
}

function ReportPart({ part }: { part: Part }) {
  switch (part.kind) {
    case "paragraph":
      return (
        <p>
          <Runs runs={part.runs} />
        </p>
      );
    case "heading": {
      const headings = ["h2", "h3", "h4", "h5", "h6"] as const;
      const Heading = headings[Math.min(4, Math.max(0, part.depth - 1))];
      return (
        <Heading>
          <Runs runs={part.runs} />
        </Heading>
      );
    }
    case "list": {
      const items = part.items.map((item, i) => (
        <li key={i}>
          <Parts parts={item} />
        </li>
      ));
      return part.ordered ? <ol start={part.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table":
      return (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {part.header.map((cell, i) => (
                  <th key={i} scope="col" style={{ textAlign: part.align[i] }}>
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {part.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td key={i} style={{ textAlign: part.align[i] }}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "code":
      return (
        <pre>
          <code>{part.text}</code>
        </pre>
      );
    case "quote":
      return (
        <blockquote>
          <Parts parts={part.parts} />
        </blockquote>
      );
    case "rule":
      return <hr />;
  }
}

function Parts({ parts }: { parts: Part[] }) {
  return parts.map((part, i) => <ReportPart key={i} part={part} />);
}

export function ReportPreview({
  runs,
  sources,
  onEvidence,
}: {
  runs: Run[];
  sources: Source[];
  onEvidence: (id: string) => void;
}) {
  return (
    <Citations.Provider value={{ sources, open: onEvidence }}>
      <Runs runs={runs} />
    </Citations.Provider>
  );
}

function ReportPriceEvidence({
  item,
  cutoff,
  taskId,
  archived,
}: {
  item: EvidenceSeries;
  cutoff: string;
  taskId: string;
  archived?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const candles = useMemo(
    () => (open ? candlesFor(item.bars.filter((b) => b.date <= cutoff)) : []),
    [open, item.bars, cutoff],
  );
  return (
    <details className="ev-details chanlun-evidence" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        缠论计算核对 · {item.symbol} · {item.evidence}
      </summary>
      {open &&
        (candles.length > 0 ? (
          <>
            <section aria-label="原始 K 线图">
              <h4>原始 K 线图</h4>
              <CandleChart
                data={candles}
                symbol={item.symbol}
                period="day"
                showControls={false}
                ariaLabel={`${item.symbol} 原始 K 线图，日线截至 ${cutoff}`}
              />
            </section>
            <ChanlunChart
              taskId={taskId}
              symbol={item.symbol}
              evidence={item.evidence}
              asOf={cutoff}
              candles={candles}
              archived={archived}
              readoutOpen
            />
          </>
        ) : (
          <p>截至研究日没有可绘制的日线。</p>
        ))}
    </details>
  );
}

export function ReportView({
  report,
  sources,
  taskId,
  cutoff,
  series,
  archivedChan,
  onEvidence,
}: {
  report: Report;
  sources: Source[];
  taskId: string;
  cutoff: string;
  series: EvidenceSeries[];
  archivedChan?: boolean;
  onEvidence: (id: string) => void;
}) {
  const dailySeries = series.filter((item) => item.bars.length > 0);
  return (
    <Citations.Provider value={{ sources, open: onEvidence }}>
      <article className="report paper">
        <h2>{report.title}</h2>
        <div className="report-meta">
          <time dateTime={report.at}>{new Date(report.at).toLocaleString("zh-CN", { hour12: false })}</time>
          <span>模型 {report.model}</span>
          <span>版本 {report.version}</span>
        </div>
        {report.earlier && (
          <p>
            <b>前序问题</b>　{report.earlier}
          </p>
        )}
        <p className="report-question">
          <b>研究问题</b>　{report.question}
        </p>
        {dailySeries.length > 0 && (
          <section aria-label="行情证据">
            <h3>行情证据</h3>
            {dailySeries.map((item) => (
              <ReportPriceEvidence
                key={item.evidence}
                taskId={taskId}
                item={item}
                cutoff={cutoff}
                archived={archivedChan}
              />
            ))}
          </section>
        )}
        <Parts parts={report.parts} />
        <footer>
          <h3>引用来源</h3>
          {report.sources.length ? (
            <ul className="sources">
              {report.sources.map((source, i) => {
                const prefix = source.match(/^\[\d+\]/)?.[0];
                return (
                  <li key={i}>
                    {prefix ? (
                      <>
                        <Citation text={prefix} />
                        {source.slice(prefix.length)}
                      </>
                    ) : (
                      source
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>本次回答没有引用来源。</p>
          )}
        </footer>
      </article>
    </Citations.Provider>
  );
}

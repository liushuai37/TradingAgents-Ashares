/** biome-ignore-all lint/suspicious/noArrayIndexKey: A completed report is immutable; native parts and cells have fixed positions and can contain identical text. */
import { Fragment, type ReactNode } from "react";
import type { Part, Run } from "../../src/cli/report/layout";
import type { Report } from "../../src/cli/report/report";

function Runs({ runs }: { runs: Run[] }) {
  return runs.map((run, index) => {
    let content: ReactNode = run.text;
    if (run.code) content = <code>{content}</code>;
    if (run.bold) content = <strong>{content}</strong>;
    if (run.italic) content = <em>{content}</em>;
    if (run.cite) content = <span className="cite">{content}</span>;
    if (run.link && /^https?:\/\//i.test(run.link)) {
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
                  <th key={i} style={{ textAlign: part.align[i] }}>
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

export function ReportView({ report }: { report: Report }) {
  return (
    <article className="report">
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
      <Parts parts={report.parts} />
      <footer>
        <h3>引用来源</h3>
        {report.sources.length ? (
          <ul className="sources">
            {report.sources.map((source, i) => (
              <li key={i}>{source}</li>
            ))}
          </ul>
        ) : (
          <p>本次回答没有引用来源。</p>
        )}
      </footer>
    </article>
  );
}

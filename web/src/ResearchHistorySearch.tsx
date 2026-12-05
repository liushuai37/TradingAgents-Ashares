import { useEffect, useRef, useState } from "react";
import { frameworkName } from "./frameworks/framework-route";
import { signalLabels } from "./frameworks/automatic-signal-labels";
import { RunSearchForm } from "./RunSearchForm";
import { sessionHref } from "./session-data";
import { modeText, request } from "./task-data";
import {
  parseSearch,
  reportTimeLabel,
  runSearchHref,
  searchBody,
  searchProblem,
  selectRun,
  signalKinds,
  tradeOutcomes,
  type HistoryRun,
  type SearchLocation,
  type SearchResults,
} from "./research-history";
import "./research-history.css";

const shanghaiTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
});

function useRunSearch(route: SearchLocation) {
  const body = JSON.stringify(searchBody(route));
  const problem = searchProblem(route.filters);
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; anchored: string; data: SearchResults }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const previous = useRef("");
  useEffect(() => {
    if (problem || previous.current === body) return;
    const controller = new AbortController();
    setFailure(undefined);
    request<SearchResults>("/api/research/history/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        const page = new URLSearchParams(window.location.hash.slice(1));
        if (page.get("view") !== "sessions" || !["search", "comparison"].includes(page.get("panel") ?? ""))
          return;
        const current = parseSearch(window.location.hash);
        if (page.get("panel") === "comparison" && current.picks.length === 2) return;
        if (JSON.stringify(searchBody(current)) !== body) return;
        const pinned = { ...current, anchor: current.filters.knownAt ? "" : data.knownAt };
        const anchored = JSON.stringify(searchBody(pinned));
        previous.current = anchored;
        setSnapshot({ key: body, anchored, data });
        if (!current.filters.knownAt && !current.anchor) {
          window.history.replaceState(window.history.state, "", runSearchHref(pinned));
          window.dispatchEvent(new Event("hashchange"));
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setFailure({ key: body, message: error instanceof Error ? error.message : "读取历史研究失败。" });
      });
    return () => controller.abort();
  }, [body, attempt, problem]);
  return {
    data: snapshot && (snapshot.key === body || snapshot.anchored === body) ? snapshot.data : undefined,
    error: problem || (failure?.key === body ? failure.message : ""),
    refresh: () => {
      previous.current = "";
      setAttempt((n) => n + 1);
    },
  };
}

export function HistoryRunCard({ run, route }: { run: HistoryRun; route: SearchLocation }) {
  const chosen = route.picks.includes(run.runId);
  const { outcome } = run;
  const href = (filters: SearchLocation["filters"]) =>
    runSearchHref({ ...route, offset: 0, filters: { ...route.filters, ...filters } });
  const sources = [
    ...new Set([
      ...run.frameworks.map((f) => frameworkName(f.frameworkId)),
      ...run.methods.map((m) => frameworkName(m.methodId)),
    ]),
  ];
  const signals = [...new Set(run.signals.map((s) => signalKinds[s.kind] ?? s.kind))];
  const hasIndex = Boolean(sources.length || signals.length || run.materials.length);
  return (
    <article className="run-hit">
      <div className="run-hit-meta">
        <strong>
          {run.symbol} · 第 {run.runNumber} 轮
        </strong>
        <span>
          研究日 <time dateTime={run.date}>{run.date}</time> · {modeText(run.mode)}
        </span>
        <label className="run-hit-choose">
          <input
            type="checkbox"
            checked={chosen}
            disabled={!chosen && route.picks.length >= 2}
            onChange={() => {
              window.location.hash = runSearchHref({ ...route, picks: selectRun(route.picks, run.runId) });
            }}
          />
          加入对比<span className="run-hit-sr"> · {run.runId}</span>
        </label>
      </div>
      <h3>{run.question || "研究问题未记录"}</h3>
      <div className="run-hit-facts">
        {sources.length > 0 && <span>框架 / 方法　{sources.join("、")}</span>}
        {signals.length > 0 && <span>信号　{signals.join("、")}</span>}
        <span>
          {outcome ? (
            <>
              复盘　{tradeOutcomes[outcome.kind] ?? outcome.kind}
              {outcome.returnPct != null
                ? " · 实际收益率 " +
                  Number(outcome.returnPct).toLocaleString("zh-CN", { maximumFractionDigits: 4 }) +
                  "%"
                : outcome.kind === "abstained"
                  ? " · 未产生交易收益率"
                  : " · 实际收益率未记录"}
            </>
          ) : (
            "尚无关联交易复盘"
          )}
        </span>
      </div>
      <nav className="run-hit-links" aria-label={run.symbol + " 第 " + run.runNumber + " 轮资料"}>
        {run.reportAvailable && run.reportHref ? (
          <a href={run.reportHref}>历史报告</a>
        ) : (
          <span>此时无可用报告</span>
        )}
        <a href={run.evidenceHref}>执行与证据</a>
        <a href={sessionHref({ session: run.sessionId, run: run.runId })}>工具调用与原始记录</a>
        <a href={sessionHref({ session: run.sessionId })}>所属会话</a>
      </nav>
      <details>
        <summary>查看归档索引</summary>
        <div className="run-index">
          <p>
            会话 <code>{run.sessionId}</code> · 轮次 <code>{run.runId}</code>
          </p>
          {run.reportKnownAt && (
            <p>
              {reportTimeLabel(run.reportTimeBasis)} ·{" "}
              <time dateTime={run.reportKnownAt}>{run.reportKnownAt}</time>
            </p>
          )}
          {!hasIndex && <p>该轮尚无可检索的框架、信号或资料版本记录。</p>}
          {run.frameworks.map((f, i) => (
            <p key={f.observationId + ":" + i}>
              {frameworkName(f.frameworkId)} · 算法{" "}
              <a href={href({ frameworkId: f.frameworkId, ruleVersion: f.ruleVersion })}>{f.ruleVersion}</a> ·
              截止 {f.asOf} · 观察 <code>{f.observationId}</code>
            </p>
          ))}
          {run.methods.map((m, i) => (
            <p key={m.methodId + ":" + i}>
              {m.methodId} · 算法{" "}
              <a href={href({ frameworkId: m.methodId, ruleVersion: m.ruleVersion })}>{m.ruleVersion}</a> ·
              证据 <code>{m.evidence}</code>
            </p>
          ))}
          {run.signals.map((s, i) => (
            <p key={s.evidence + ":" + i}>
              {signalKinds[s.kind] ?? s.kind} · {signalLabels[s.status] ?? s.status} · {s.source} · 证据{" "}
              <code>{s.evidence}</code>
            </p>
          ))}
          {run.materials.map((m, i) => (
            <p key={m.id + ":" + i}>
              {m.id} · <a href={href({ materialId: m.id, materialVersion: m.version })}>{m.version}</a>
            </p>
          ))}
          {outcome && (
            <p>
              复盘日期 {outcome.asOf} ·{" "}
              <a href={sessionHref({ session: run.sessionId }) + "&panel=cycle"}>查看复盘记录</a>
            </p>
          )}
        </div>
      </details>
    </article>
  );
}

export default function ResearchHistorySearch({ hash }: { hash: string }) {
  const route = parseSearch(hash);
  const { data, error, refresh } = useRunSearch(route);
  const previous = Math.max(0, route.offset - route.limit);
  return (
    <>
      <RunSearchForm key={JSON.stringify([route.filters, route.limit])} route={route} refresh={refresh} />
      <section className="paper run-search-results" aria-label="检索结果">
        <header>
          <h2>命中轮次</h2>
          {data && (
            <small>
              {data.items.length
                ? "本页第 " + (data.offset + 1) + "–" + (data.offset + data.items.length) + " 轮"
                : "本页 0 轮"}{" "}
              · 知识截止{" "}
              <time dateTime={data.knownAt} title={data.knownAt}>
                {shanghaiTime.format(new Date(data.knownAt))}（上海）
              </time>
            </small>
          )}
        </header>
        <div className="run-compare-bar">
          <span>待对比 {route.picks.length} / 2 轮</span>
          {route.picks.map((id) => (
            <a
              key={id}
              className="plain-button"
              title={id}
              aria-label={"移除待对比轮次 " + id}
              href={runSearchHref({ ...route, picks: selectRun(route.picks, id) })}
            >
              {id.slice(0, 8)} ×
            </a>
          ))}
          {route.picks.length === 2 && (
            <a className="primary" href={runSearchHref(route, "comparison")}>
              对比研究判断
            </a>
          )}
        </div>
        {error && (
          <p className="error-note" role="alert">
            {error}{" "}
            <button type="button" onClick={refresh}>
              重新读取
            </button>
          </p>
        )}
        {!error && !data && <p role="status">正在检索归档轮次…</p>}
        {data?.items.map((run) => (
          <HistoryRunCard key={run.runId} run={run} route={route} />
        ))}
        {!error && data?.items.length === 0 && (
          <p className="blank-state">
            当前页没有符合条件的研究轮次。
            {route.filters.symbol && route.filters.symbol !== "A股市场" && (
              <a href={"#view=monitor&symbol=" + encodeURIComponent(route.filters.symbol)}>
                查看 {route.filters.symbol} 的行情与结构
              </a>
            )}
          </p>
        )}
        {(route.offset > 0 || data?.nextOffset != null) && (
          <nav className="history-pages" aria-label="检索结果翻页">
            {route.offset > 0 && (
              <a className="plain-button" href={runSearchHref({ ...route, offset: previous })}>
                上一页结果
              </a>
            )}
            第 {Math.floor(route.offset / route.limit) + 1} 页
            {data?.nextOffset != null && (
              <a className="plain-button" href={runSearchHref({ ...route, offset: data.nextOffset })}>
                下一页结果
              </a>
            )}
          </nav>
        )}
      </section>
    </>
  );
}

import { CommentOutlined, FolderOpenOutlined, RightOutlined } from "@ant-design/icons";
import { type FormEvent, lazy, Suspense, useEffect, useRef, useState } from "react";
import { shanghaiToday } from "./dataset-query";
import { SessionCyclePanel, SessionCyclePage } from "./cycle/SessionCycle";
import { RunFrameworkEvidence } from "./frameworks/RunFrameworkEvidence";
import { pageSize, symbolPattern } from "./history-query";
import { manualSymbol } from "./instrument-search";
import { SessionJournal } from "./SessionJournal";
import { SessionProposals } from "./SessionProposals";
import { SessionTrades } from "./SessionTrades";
import { followupIntent, type ResearchSession, sessionHref, sessionRoute, sessionsApi } from "./session-data";
import { activeTask, modeText, request, statusText, type Task, taskHref } from "./task-data";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import { parseSearch, runSearchHref } from "./research-history";
import "./sessions.css";

const ResearchHistorySearch = lazy(() => import("./ResearchHistorySearch"));
const ResearchComparison = lazy(() => import("./ResearchComparison"));

const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "medium",
  timeStyle: "short",
});
function timeLabel(value: string | null | undefined) {
  return value && Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : "未记录";
}
function sessionSource(source: string) {
  return (
    (
      {
        MANUAL: "手动发起",
        AUTO_SIGNAL: "自动研究信号",
        TRADE_IMPORT: "成交补录",
        SIGNAL: "信号触发",
        SIGNAL_TRIGGER: "信号触发",
      } as Record<string, string>
    )[source] ?? source
  );
}
function stateLabel(session: ResearchSession) {
  if (session.archivedAt) return "已归档";
  return (
    ({ suspended: "已休眠", running: "运行中", failed: "失败", created: "已创建" } as Record<string, string>)[
      session.status
    ] ?? session.status
  );
}
function Problem({ message, retry }: { message?: string; retry: () => void }) {
  return message ? (
    <p role="alert" className="error-note">
      {message}{" "}
      <button type="button" onClick={retry}>
        重新读取
      </button>
    </p>
  ) : null;
}
function PageNav({ page, more, href }: { page: number; more: boolean; href: (p: number) => string }) {
  if (page === 1 && !more) return null;
  return (
    <nav className="history-pages" aria-label="翻页">
      {page > 1 && (
        <a className="plain-button" href={href(page - 1)}>
          上一页
        </a>
      )}
      第 {page} 页
      {more && (
        <a className="plain-button" href={href(page + 1)}>
          下一页
        </a>
      )}
    </nav>
  );
}

function Directory({ symbol, page }: { symbol: string; page: number }) {
  const [draft, setDraft] = useState(symbol);
  const params = new URLSearchParams({ limit: String(pageSize + 1), offset: String((page - 1) * pageSize) });
  if (symbol) params.set("symbol", symbol);
  const result = useMonitorSnapshot<{ sessions: ResearchSession[] }>(`${sessionsApi}?${params}`, true);
  const sessions = result.data?.sessions;
  return (
    <>
      <form
        className="paper history-filter"
        onSubmit={(e) => {
          e.preventDefault();
          const hash = sessionHref({ symbol: draft.trim().toUpperCase() });
          if (hash === window.location.hash) result.refresh();
          else window.location.hash = hash;
        }}
      >
        <div className="history-filter-field">
          <label htmlFor="session-symbol">股票代码或 A 股市场</label>
          <input
            id="session-symbol"
            type="search"
            pattern={symbolPattern}
            value={draft}
            placeholder="例如 601398 或 601398.SH"
            onChange={(e) => setDraft(e.target.value.trim().toUpperCase())}
          />
        </div>
        <button type="submit" className="primary">
          查询会话
        </button>
        {symbol && (
          <a className="plain-button" href={sessionHref()}>
            全部会话
          </a>
        )}
      </form>
      <Problem message={result.error} retry={result.refresh} />
      {!sessions && !result.error && <p role="status">正在读取会话…</p>}
      {sessions && (
        <div className="paper history-list">
          {sessions.slice(0, pageSize).map((s) => (
            <a key={s.id} href={sessionHref({ symbol, session: s.id })}>
              <span className="tile-icon">
                <FolderOpenOutlined />
              </span>
              <span className="history-name">
                <strong>{s.symbol ?? "标的未记录"}</strong>
                <span>
                  {sessionSource(s.source)} · {s.id.slice(0, 8)}
                </span>
              </span>
              <span className="history-meta">
                {s.runCount} 轮研究<small>{s.mode ? modeText(s.mode) : "来源未记录"}</small>
              </span>
              <span className="history-created">创建于 {timeLabel(s.createdAt)}</span>
              <span>{stateLabel(s)}</span>
              <RightOutlined />
            </a>
          ))}
          {!sessions.length && <p className="blank-state">当前页没有符合条件的会话。</p>}
        </div>
      )}
      <PageNav
        page={page}
        more={(sessions?.length ?? 0) > pageSize}
        href={(page) => sessionHref({ symbol, page })}
      />
    </>
  );
}

export function RunEntry({ task, journalHref }: { task: Task; journalHref: string }) {
  return (
    <article className="session-run">
      <div className="session-run-meta">
        <strong>第 {task.runNumber ?? "—"} 轮</strong> · 截至 {task.input.date || "未记录"}
        <span className={`state state-${task.status}`}>
          <span />
          {statusText[task.status]}
        </span>
      </div>
      <h3>{task.input.question || "原问题未记录"}</h3>
      {task.error && <p className="error-note">{task.error}</p>}
      <nav aria-label={`第 ${task.runNumber ?? "—"} 轮研究资料`}>
        {task.status === "succeeded" && <a href={taskHref(task.id, "report")}>研究报告</a>}
        <a href={taskHref(task.id, "flow")}>执行轨迹与证据</a>
        <a href={journalHref}>对话与原始记录</a>
      </nav>
    </article>
  );
}

function Actions({
  session,
  latest,
  onCreate,
  reload,
}: {
  session: ResearchSession;
  latest?: Task;
  onCreate: (task: Task) => void;
  reload: () => void;
}) {
  const [date, setDate] = useState(shanghaiToday());
  const [question, setQuestion] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [inheritFrameworks, setInheritFrameworks] = useState(true);
  const latestQuery = useMonitorSnapshot<Task>(
    session.lastRunId && !latest ? `/api/research/tasks/${encodeURIComponent(session.lastRunId)}` : null,
    false,
  );
  const previous = latest ?? latestQuery.data;
  const hasFrameworks = Boolean(previous?.input.frameworkInstanceIds?.length);
  const intent = useRef<ReturnType<typeof followupIntent>>(undefined);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const path = `${sessionsApi}/${encodeURIComponent(session.id)}`;
  const busy = Boolean(session.lastRunStatus && activeTask(session.lastRunStatus));
  const archived = Boolean(session.archivedAt);
  async function submit(event: FormEvent, archive: boolean) {
    event.preventDefault();
    if (operation.current || busy || archived) return;
    const ctl = new AbortController();
    operation.current = ctl;
    setMessage("");
    setPending(true);
    try {
      if (archive) {
        await request(`${path}/archive`, { method: "PUT", signal: ctl.signal });
        if (!ctl.signal.aborted) {
          setConfirm(false);
          reload();
        }
      } else {
        const next = followupIntent(
          question,
          date,
          shanghaiToday(),
          intent.current,
          !hasFrameworks || inheritFrameworks,
        );
        intent.current = next;
        const run = await request<Task>(`${path}/runs`, {
          method: "POST",
          signal: ctl.signal,
          body: next.body,
          headers: { "Content-Type": "application/json", "Idempotency-Key": next.key },
        });
        if (!ctl.signal.aborted) {
          intent.current = undefined;
          onCreate(run);
        }
      }
    } catch (reason) {
      if (!ctl.signal.aborted) {
        setMessage(reason instanceof Error ? reason.message : "会话操作失败。");
        reload();
      }
    } finally {
      if (!ctl.signal.aborted) setPending(false);
      operation.current = null;
    }
  }
  return (
    <aside className="paper form-paper session-actions">
      <h2>{session.runCount > 0 ? "继续研究" : "开始首轮研究"}</h2>
      {archived ? (
        <p>已于 {timeLabel(session.archivedAt)} 归档，可查阅历史研究。</p>
      ) : (
        <>
          {busy && (
            <p role="status">
              当前轮次{session.lastRunStatus && statusText[session.lastRunStatus]}。
              {session.lastRunId && (
                <a className="text-action" href={taskHref(session.lastRunId, "flow")}>
                  查看进度
                </a>
              )}
            </p>
          )}
          {!session.mode || !session.symbol ? (
            <p>
              历史会话缺少研究对象或数据来源。
              <a className="text-action" href="#view=new">
                发起新研究
              </a>
            </p>
          ) : (
            <form className="research-form" onSubmit={(event) => void submit(event, false)}>
              <label htmlFor="session-question">研究问题</label>
              <textarea
                id="session-question"
                required
                maxLength={2000}
                rows={4}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
              />
              <label htmlFor="session-date">数据截止日</label>
              <input
                id="session-date"
                type="date"
                required
                max={shanghaiToday()}
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
              {hasFrameworks && (
                <label>
                  <input
                    type="checkbox"
                    checked={inheritFrameworks}
                    onChange={(e) => setInheritFrameworks(e.target.checked)}
                  />{" "}
                  沿用上轮框架观察配置
                </label>
              )}
              <button className="primary" type="submit" disabled={busy || pending || !question.trim()}>
                提交研究
              </button>
            </form>
          )}
          {confirm ? (
            <div className="session-archive">
              <p>归档后仅可查阅，无法在本会话继续提问或重试。</p>
              <button type="button" disabled={busy || pending} onClick={(event) => void submit(event, true)}>
                确认归档
              </button>
              <button type="button" disabled={pending} onClick={() => setConfirm(false)}>
                取消
              </button>
            </div>
          ) : (
            <button
              className="plain-button session-archive"
              type="button"
              disabled={busy || pending}
              onClick={() => setConfirm(true)}
            >
              归档会话
            </button>
          )}
        </>
      )}
      {message && (
        <p role="alert" className="error-note">
          {message}
        </p>
      )}
    </aside>
  );
}

function Detail({
  route,
  onCreate,
}: {
  route: ReturnType<typeof sessionRoute>;
  onCreate: (task: Task) => void;
}) {
  const path = `${sessionsApi}/${encodeURIComponent(route.session)}`;
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const info = useMonitorSnapshot<ResearchSession>(path, true);
  const runs = useMonitorSnapshot<{ runs: Task[] }>(
    `${path}/history?limit=${pageSize + 1}&offset=${(route.page - 1) * pageSize}`,
    true,
  );
  const session = info.data;
  const items = runs.data?.runs;
  return (
    <>
      <a className="text-action" href={sessionHref({ symbol: route.symbol })}>
        返回会话列表
      </a>
      <Problem message={info.error} retry={info.refresh} />
      {!session && !info.error && <p role="status">正在读取会话…</p>}
      {session && (
        <>
          <section className="paper session-heading">
            <h2>
              {session.symbol ?? "标的未记录"} · {stateLabel(session)}
            </h2>
            <p>
              {sessionSource(session.source)} · {session.mode ? modeText(session.mode) : "来源未记录"} ·
              创建于 {timeLabel(session.createdAt)} · 共 {session.runCount} 轮
            </p>
            <small>会话编号 {session.id}</small>{" "}
            <a className="text-action" href={runSearchHref({ filters: { sessionId: session.id } })}>
              检索本会话轮次
            </a>
          </section>
          <SessionCyclePanel session={session} changed={info.refresh} />
          <div className="session-columns">
            <section className="paper session-runs">
              <h2>历次研究</h2>
              <Problem message={runs.error} retry={runs.refresh} />
              {!items && !runs.error && <p role="status">正在读取研究历史…</p>}
              {items?.slice(0, pageSize).map((task) => (
                <RunEntry key={task.id} task={task} journalHref={sessionHref({ ...route, run: task.id })} />
              ))}
              {items?.length === 0 && <p>{session.runCount ? "当前页没有研究记录。" : "尚未执行研究。"}</p>}
              <PageNav
                page={route.page}
                more={(items?.length ?? 0) > pageSize}
                href={(page) => sessionHref({ ...route, run: "", page })}
              />
            </section>
            <Actions
              session={session}
              key={session.lastRunId ?? session.id}
              latest={items?.find((run) => run.id === session.lastRunId)}
              onCreate={onCreate}
              reload={() => {
                info.refresh();
                runs.refresh();
              }}
            />
          </div>
          <SessionProposals session={session} onDecision={() => setLedgerRevision((n) => n + 1)} />
          {session.lastRunId && (
            <RunFrameworkEvidence
              key={session.lastRunId}
              sessionId={session.id}
              runId={session.lastRunId}
              symbol={session.symbol}
              title="最近一轮留存的研究框架观察"
            />
          )}
          {session.symbol && session.symbol !== "A股市场" && (
            <SessionTrades key={ledgerRevision} route={route} />
          )}
        </>
      )}
    </>
  );
}

export default function SessionsPage({ hash, onCreate }: { hash: string; onCreate: (task: Task) => void }) {
  const route = sessionRoute(hash);
  const panel = new URLSearchParams(hash.slice(1)).get("panel");
  const search = parseSearch(hash);
  const inSearch = panel === "search" || panel === "comparison";
  const directorySymbol = route.symbol === "A股市场" ? route.symbol : manualSymbol("stock", route.symbol);
  return (
    <div className="sessions-page">
      <header className="page-title">
        <span className="tile-icon">
          <CommentOutlined />
        </span>
        <h1>研究会话中心</h1>
      </header>
      {(!route.session || inSearch) && (
        <nav className="session-center-nav" aria-label="研究会话视图">
          <a href={sessionHref()} aria-current={inSearch ? undefined : "page"}>会话目录</a>
          <a
            href={inSearch ? runSearchHref(search) : runSearchHref({ filters: { symbol: directorySymbol } })}
            aria-current={inSearch ? "page" : undefined}
          >
            历史检索
          </a>
        </nav>
      )}
      {inSearch ? (
        <Suspense fallback={<p role="status">正在载入历史研究…</p>}>
          {panel === "comparison" && search.picks.length === 2 ? (
            <ResearchComparison
              left={search.picks[0]}
              right={search.picks[1]}
              backHref={runSearchHref(search)}
              knownAt={search.filters.knownAt || search.anchor || undefined}
            />
          ) : (
            <ResearchHistorySearch hash={hash} />
          )}
        </Suspense>
      ) : route.session && panel === "cycle" ? (
        <SessionCyclePage sid={route.session} key={route.session} />
      ) : route.session && route.run ? (
        <SessionJournal key={hash} route={route} />
      ) : route.session && route.knownAt ? (
        <>
          <a className="text-action" href={sessionHref({ ...route, asOf: "", knownAt: "" })}>
            返回所属会话
          </a>
          <SessionTrades route={route} />
        </>
      ) : route.session ? (
        <Detail key={route.session} route={route} onCreate={onCreate} />
      ) : (
        <Directory key={route.symbol} symbol={route.symbol} page={route.page} />
      )}
    </div>
  );
}

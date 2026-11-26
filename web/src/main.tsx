import { Alert, Button, ConfigProvider, Input, Radio, Tabs } from "antd";
import { type FormEvent, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Report } from "../../src/cli/report/report";
import type { EventEnvelope } from "../../src/contracts/events";
import { type ProgressRow, progressRow } from "./progress";
import { ReportView } from "./ReportView";
import "./style.css";

type InputSnapshot = { symbol: string; date: string; question: string; mode: "offline" | "tushare" };
type Task = { id: string; status: "running" | "succeeded" | "failed"; input: InputSnapshot; error?: string };
const api = "/api/research/tasks";
const sample: InputSnapshot = {
  symbol: "600519.SH",
  date: "2026-11-20",
  question: "请分析近期日线价格走势，列出数据依据和研究局限。",
  mode: "offline",
};

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = Array.isArray(body.detail)
      ? body.detail.map((e: { msg: string }) => e.msg).join("，")
      : body.detail;
    throw new Error(typeof detail === "string" ? detail : `请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

function ResearchForm({ onCreate }: { onCreate: (id: string) => void }) {
  const [input, setInput] = useState(sample);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setError("");
    setSubmitting(true);
    try {
      const task = await request<Task>(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...input,
          question: input.question.trim(),
          symbol: input.symbol.trim().toUpperCase(),
        }),
      });
      onCreate(task.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="panel form-panel" aria-labelledby="form-heading">
      <h2 id="form-heading">发起研究</h2>
      <form onSubmit={submit}>
        <fieldset>
          <legend>数据源</legend>
          <Radio.Group
            value={input.mode}
            onChange={(e) => setInput({ ...input, mode: e.target.value })}
            optionType="button"
            buttonStyle="solid"
            options={[
              { value: "offline", label: "离线样本" },
              { value: "tushare", label: "Tushare" },
            ]}
          />
          <p className="hint">
            {input.mode === "offline"
              ? "合成日线样本覆盖 600519.SH，日期为 2026-11-16 至 2026-11-20。"
              : "使用服务端配置的 Tushare 凭据读取日终行情。"}
          </p>
        </fieldset>
        <label htmlFor="symbol">证券代码</label>
        <Input
          id="symbol"
          required
          pattern="[0-9]{6}\.(SH|SZ|BJ|sh|sz|bj)"
          title="请输入六位代码及交易所后缀，例如 600519.SH"
          value={input.symbol}
          onChange={(e) => setInput({ ...input, symbol: e.target.value.toUpperCase() })}
        />
        <label htmlFor="date">研究日期</label>
        <Input
          id="date"
          type="date"
          required
          value={input.date}
          onChange={(e) => setInput({ ...input, date: e.target.value })}
        />
        <label htmlFor="question">研究问题</label>
        <Input.TextArea
          id="question"
          required
          rows={4}
          value={input.question}
          onChange={(e) => setInput({ ...input, question: e.target.value })}
        />
        {error && <Alert type="error" showIcon message={error} />}
        <Button
          type="primary"
          htmlType="submit"
          size="large"
          block
          loading={submitting}
          disabled={!input.question.trim()}
        >
          发起研究
        </Button>
      </form>
    </section>
  );
}

function Monitor({ id }: { id: string }) {
  const path = `${api}/${encodeURIComponent(id)}`;
  const [task, setTask] = useState<Task>();
  const [rows, setRows] = useState<ProgressRow[]>([]);
  const [tab, setTab] = useState("events");
  const [message, setMessage] = useState("");
  const [report, setReport] = useState<Report>();
  const [reportError, setReportError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let latest = -1;
    request<Task>(path, { signal: controller.signal })
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setTask(snapshot);
        stream = new EventSource(`${path}/events`);
        stream.onopen = () => setMessage("");
        stream.addEventListener("progress", (e: MessageEvent<string>) => {
          const envelope: EventEnvelope = JSON.parse(e.data);
          if (envelope.v !== 1 || envelope.seq <= latest) return;
          latest = envelope.seq;
          const row = progressRow(envelope);
          if (row) setRows((previous) => [...previous, row]);
        });
        stream.addEventListener("terminal", (e: MessageEvent<string>) => {
          stream?.close();
          const { status, error } = JSON.parse(e.data);
          setTask({ ...snapshot, status, error });
          setMessage("");
        });
        stream.onerror = () => setMessage("进度连接中断，正在重新连接…");
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setMessage(reason.message);
      });
    return () => {
      controller.abort();
      stream?.close();
    };
  }, [path]);
  useEffect(() => {
    if (task?.status !== "succeeded") return;
    const controller = new AbortController();
    setReportError("");
    request<Report>(`${path}/report`, { signal: controller.signal, cache: attempt ? "reload" : "default" })
      .then((result) => {
        if (!controller.signal.aborted) setReport(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setReportError(reason.message);
      });
    return () => controller.abort();
  }, [task?.status, path, attempt]);

  return (
    <section className="panel monitor" aria-label="本次研究">
      <div className="heading-row">
        <div>
          <h2>{task?.input.symbol || "本次研究"}</h2>
          {task && (
            <p className="meta">
              {task.input.date}　·　{task.input.mode === "offline" ? "离线样本" : "Tushare"}
            </p>
          )}
        </div>
        {task && (
          <span className={`status ${task.status}`}>
            {{ running: "运行中", succeeded: "已完成", failed: "失败" }[task.status]}
          </span>
        )}
      </div>
      {message && (
        <p role="status" className="hint">
          {message}
        </p>
      )}
      {task?.error && <Alert type="error" message={task.error} showIcon />}
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "events",
            label: "执行进度",
            children: (
              <>
                {rows.length === 0 ? (
                  <p className="empty">
                    {task?.status === "failed" ? "任务结束前没有可显示的进度事件。" : "等待读取研究事件…"}
                  </p>
                ) : (
                  <ol className="timeline" aria-label="事件时间线">
                    {rows.map((row) => (
                      <li key={row.seq}>
                        <time dateTime={row.ts}>
                          {new Date(row.ts).toLocaleTimeString("zh-CN", { hour12: false })}
                        </time>
                        <div>
                          <strong>{row.title}</strong>
                          <code>{row.type}</code>
                          {row.detail && <p>{row.detail}</p>}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
                {task?.status === "succeeded" && (
                  <Button type="primary" onClick={() => setTab("report")}>
                    查看报告
                  </Button>
                )}
              </>
            ),
          },
          {
            key: "report",
            label: "研究报告",
            disabled: task?.status !== "succeeded",
            children: report ? (
              <ReportView report={report} />
            ) : reportError ? (
              <Alert
                type="error"
                showIcon
                message={reportError}
                action={<Button onClick={() => setAttempt(attempt + 1)}>重新读取</Button>}
              />
            ) : (
              <p role="status">正在读取报告…</p>
            ),
          },
        ]}
      />
    </section>
  );
}

function taskInUrl() {
  return new URLSearchParams(window.location.hash.slice(1)).get("task") || "";
}

function App() {
  const [id, setId] = useState(taskInUrl);
  useEffect(() => {
    const change = () => setId(taskInUrl());
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  function openTask(taskId: string) {
    window.location.hash = new URLSearchParams({ task: taskId }).toString();
    setId(taskId);
  }
  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: "#145b9e",
          borderRadius: 6,
          fontFamily: 'system-ui, "Microsoft YaHei", sans-serif',
        },
      }}
    >
      <header>
        <div className="shell brand">
          TradingAgents <span>A 股投研工作台</span>
        </div>
      </header>
      <main className="shell">
        <h1>研究控制台</h1>
        <div className="workspace">
          <ResearchForm onCreate={openTask} />
          {id ? (
            <Monitor key={id} id={id} />
          ) : (
            <section className="panel placeholder">
              <h2>执行进度</h2>
              <p>发起研究后，可在此查看执行事件和研究报告。</p>
            </section>
          )}
        </div>
      </main>
    </ConfigProvider>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);

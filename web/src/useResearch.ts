import { useEffect, useState } from "react";
import type { Report } from "../../src/cli/report/report";
import type { EventEnvelope } from "../../src/contracts/events";
import type {
  ComparisonSnapshot,
  DatasetSnapshot,
  ExtensionSnapshot,
  MarketSnapshot,
} from "../../src/web/evidence";
import type { EvidenceSeries } from "./EvidencePanel";
import { activeTask, advanceTask, api, request, type Task, type TaskStatus } from "./task-data";

export function useResearch(id: string, refreshList: () => void) {
  const path = `${api}/${encodeURIComponent(id)}`;
  const [task, setTask] = useState<Task>();
  const [events, setEvents] = useState<EventEnvelope[]>([]);
  const [series, setSeries] = useState<EvidenceSeries[]>([]);
  const [tables, setTables] = useState<DatasetSnapshot[]>([]);
  const [comparisons, setComparisons] = useState<ComparisonSnapshot[]>([]);
  const [markets, setMarkets] = useState<MarketSnapshot[]>([]);
  const [extensions, setExtensions] = useState<ExtensionSnapshot[]>([]);
  const [report, setReport] = useState<Report>();
  const [connection, setConnection] = useState("");
  const [error, setError] = useState("");
  const [reportError, setReportError] = useState("");
  const [seriesError, setSeriesError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [snapVersion, setSnapVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let latest = -1;
    setError("");
    request<Task>(path, { signal: controller.signal, cache: attempt ? "reload" : "default" })
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setTask(snapshot);
        setEvents([]);
        stream = new EventSource(`${path}/events`);
        stream.onopen = () => setConnection("");
        stream.onerror = () => setConnection("正在重新连接事件流…");
        stream.addEventListener("status", (e: MessageEvent<string>) => {
          if (controller.signal.aborted) return;
          const state: { status: TaskStatus } = JSON.parse(e.data);
          setTask((current) => advanceTask(current ?? snapshot, state));
        });
        stream.addEventListener("progress", (e: MessageEvent<string>) => {
          const envelope: EventEnvelope = JSON.parse(e.data);
          if (envelope.v !== 1 || envelope.seq <= latest) return;
          latest = envelope.seq;
          if (envelope.event.type === "tool.completed" && envelope.event.evidence)
            setSnapVersion((seq) => seq + 1);
          // The report holds final prose. The workbench tracks observable milestones.
          if (envelope.event.type !== "model.text.delta" && envelope.event.type !== "model.reasoning.delta")
            setEvents((previous) => [...previous, envelope]);
        });
        stream.addEventListener("terminal", (e: MessageEvent<string>) => {
          stream?.close();
          const end = JSON.parse(e.data);
          if (controller.signal.aborted) return;
          setTask((current) => advanceTask(current ?? snapshot, { status: end.status, error: end.error }));
          setConnection("");
          setSnapVersion((seq) => seq + 1);
          if (activeTask(snapshot.status)) refreshList();
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => {
      controller.abort();
      stream?.close();
    };
  }, [path, attempt, refreshList]);

  useEffect(() => {
    const controller = new AbortController();
    request<{
      series: EvidenceSeries[];
      tables?: DatasetSnapshot[];
      comparisons?: ComparisonSnapshot[];
      markets?: MarketSnapshot[];
      extensions?: ExtensionSnapshot[];
    }>(`${path}/evidence`, {
      signal: controller.signal,
      cache: snapVersion || attempt ? "reload" : "default",
    })
      .then((data) => {
        if (!controller.signal.aborted) {
          setSeries(data.series);
          setTables(data.tables ?? []);
          setComparisons(data.comparisons ?? []);
          setMarkets(data.markets ?? []);
          setExtensions(data.extensions ?? []);
          setSeriesError("");
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) setSeriesError(err.message);
      });
    return () => controller.abort();
  }, [path, snapVersion, attempt]);

  useEffect(() => {
    if (task?.status !== "succeeded") return;
    const controller = new AbortController();
    request<Report>(`${path}/report`, { signal: controller.signal, cache: attempt ? "reload" : "default" })
      .then((result) => {
        if (!controller.signal.aborted) {
          setReport(result);
          setReportError("");
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) setReportError(err.message);
      });
    return () => controller.abort();
  }, [path, task?.status, attempt]);
  return {
    task,
    updateTask: (updated: Task) => {
      setTask((current) => (current ? advanceTask(current, updated) : updated));
      refreshList();
    },
    events,
    series,
    tables,
    comparisons,
    markets,
    extensions,
    report,
    connection,
    error,
    reportError,
    seriesError,
    retry: () => setAttempt((n) => n + 1),
  };
}

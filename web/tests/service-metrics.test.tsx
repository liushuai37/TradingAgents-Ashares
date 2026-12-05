import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type ServiceMetrics, ServiceMetricsResults } from "../src/ServiceMetricsMonitor";

const snapshot: ServiceMetrics = {
  service: "market-data-service",
  observedAt: "2026-12-05T06:00:00Z",
  jvm: {
    uptimeSeconds: 6188,
    heapUsedBytes: 512 * 1024 ** 2,
    heapMaxBytes: 2 * 1024 ** 3,
    threads: 19,
    processCpuRatio: 0.255,
    gcSeconds: 0,
  },
  http: { requests: 16, clientErrors: 2, serverErrors: 1, active: 3, meanDurationMs: 2.5 },
  tushare: { requests: 0, errors: 0, meanDurationMs: null },
};

test("service telemetry renders JVM units, current HTTP concurrency, classified failures and latency", () => {
  const html = renderToStaticMarkup(<ServiceMetricsResults snapshot={snapshot} />);
  for (const label of [
    "512 MiB / 2 GiB",
    "19 个",
    "25.5%",
    "1 小时 43 分",
    "0 秒",
    "当前处理中 3 个",
    "4xx 2 · 5xx 1",
    "2.5 ms",
    "14:00:00",
  ]) {
    expect(html).toContain(label);
  }
  expect(html).toContain("TuShare 调用</th><td>0</td><td>0</td><td>—</td>");
});

test("missing JVM readings and unmeasured request latency stay distinct from measured zero", () => {
  const html = renderToStaticMarkup(
    <ServiceMetricsResults
      snapshot={{
        ...snapshot,
        jvm: { ...snapshot.jvm, processCpuRatio: null, heapMaxBytes: null },
        http: { ...snapshot.http, meanDurationMs: 0 },
      }}
    />,
  );
  expect(html).toContain("CPU 使用率</dt><dd>—</dd>");
  expect(html).toContain("512 MiB / —");
  expect(html).toContain("0 ms");
});

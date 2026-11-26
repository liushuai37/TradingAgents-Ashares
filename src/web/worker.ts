// One research task per process. stdout carries JSON lines for the Web server.
import { readFileSync } from "node:fs";
import { runResearch } from "./research.js";

function emit(frame: object): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const report = await runResearch(input, (envelope, series, table) => {
    if (envelope.event.type !== "model.reasoning.delta") emit({ event: envelope, series, table });
  });
  emit({ report });
} catch (error) {
  const message = error instanceof Error ? error.message : "研究执行失败";
  emit({ error: message });
  process.exitCode = 1;
}

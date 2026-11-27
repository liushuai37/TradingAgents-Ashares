// One research task per process. stdout carries JSON lines for the Web server.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { runResearch } from "./research.js";

function emit(frame: object): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

// The supervisor keeps the request pipe open. Stop work immediately if its process disappears.
const inputPipe =
  process.env.RESEARCH_SUPERVISED === "1" ? createInterface({ input: process.stdin }) : undefined;
const parentGone = () => process.exit(1);
inputPipe?.once("close", parentGone);

try {
  const raw = inputPipe
    ? await new Promise<string>((resolve) => inputPipe.once("line", resolve))
    : readFileSync(0, "utf8");
  const input = JSON.parse(raw);
  const report = await runResearch(input, (envelope, series, table, comparison, market, extension) => {
    if (envelope.event.type !== "model.reasoning.delta")
      emit({ event: envelope, series, table, comparison, market, extension });
  });
  emit({ report });
} catch (error) {
  const message = error instanceof Error ? error.message : "研究执行失败";
  emit({ error: message });
  process.exitCode = 1;
} finally {
  inputPipe?.off("close", parentGone);
  inputPipe?.close();
  if (inputPipe) process.stdin.destroy();
}

// Keep stdout reserved for reports, evidence and the JSON protocol.
export function serviceLog(
  logger: "research.engine" | "tushare.cli",
  level: "INFO" | "WARNING" | "ERROR",
  message: string,
  error?: unknown,
) {
  if (process.env.RESEARCH_LOG_STDERR !== "1") return;
  let traceback: string | undefined;
  if (error instanceof Error) {
    const frames = error.stack?.split("\n").filter((line) => /^\s+at\s/.test(line));
    if (frames?.length) traceback = [error.name, ...frames.slice(0, 16)].join("\n");
  }
  process.stderr.write(`${JSON.stringify({ logger, level, message, traceback })}\n`);
}

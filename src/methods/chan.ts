import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolRefusalError } from "../tools/tool.js";
import type { PriceSeries } from "../web/evidence.js";
import { METHOD_RESULT, type MethodResult } from "./contract.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const localPython = join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
export async function analyzeChan(
  series: PriceSeries,
  asOf: string,
  signal: AbortSignal,
): Promise<MethodResult> {
  const python = process.env.RESEARCH_PYTHON || (existsSync(localPython) ? localPython : "python");
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      python,
      ["-X", "utf8", "-m", "server.chanlun.cli"],
      {
        cwd: root,
        encoding: "utf8",
        signal,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) reject(new ToolRefusalError(stderr.trim() || `缠论引擎未能运行：${error.message}`));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify({ series, asOf }));
  });
  return METHOD_RESULT.parse(JSON.parse(output));
}

import { loadSettings, resolvePaths } from "../src/config/index.js";
import { runtimeSettings } from "../src/web/runtime-settings.js";

try {
  const settings = await loadSettings(process.env);
  if (settings.model?.provider === "chatgpt") {
    const { ChatGPTAuth } = await import("../src/models/chatgpt-auth.js");
    const auth = new ChatGPTAuth({ path: resolvePaths().chatgptAuth });
    if (!(await auth.canUsePlan().catch(() => false))) delete settings.model;
  }
  process.stdout.write(JSON.stringify(runtimeSettings(settings, process.env)));
} catch {
  process.exitCode = 1;
}

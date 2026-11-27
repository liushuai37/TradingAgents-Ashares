import { createHash } from "node:crypto";
import type { Settings } from "../config/index.js";
import { VERSION } from "../contracts/index.js";
import { CATALOG, type CatalogProvider } from "../models/catalog.js";

const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");

export function routeBindings(model: Settings["model"], env: NodeJS.ProcessEnv) {
  return {
    sourceBinding: fingerprint(env.TUSHARE_BASE_URL ?? "https://api.tushare.pro"),
    ...(model?.provider === "openai-compatible" ? { modelBinding: fingerprint(model.baseURL) } : {}),
  };
}

function availableProfiles(settings: Settings, env: NodeJS.ProcessEnv, selected?: string) {
  const providers = new Set<string>(settings.connected);
  const profiles = new Set<string>();
  if (settings.model) providers.add(settings.model.provider);
  if (selected) profiles.add(selected);
  for (const provider of providers) {
    if (Object.hasOwn(CATALOG, provider)) {
      for (const item of CATALOG[provider as CatalogProvider]) profiles.add(`${provider}/${item.id}`);
    }
  }
  for (const name of (env.RESEARCH_MODEL_PROFILES ?? "").split(",").map((entry) => entry.trim())) {
    if (providers.has(name.split("/")[0] ?? "")) profiles.add(name);
  }
  const secrets = [...settings.keys, env.TUSHARE_TOKEN ?? ""].filter(Boolean);
  return [...profiles].filter(
    (name) =>
      /^[a-z-]+\/[\w.][\w./:+-]{0,174}$/.test(name) &&
      !name.includes("://") &&
      !secrets.some((key) => name.includes(key)),
  );
}

/** The browser selects names. Credentials and destinations are resolved only from the server configuration. */
export function runtimeSettings(settings: Settings, env: NodeJS.ProcessEnv) {
  const current = settings.model;
  const selected = current && `${current.provider}/${current.model}`;
  const identifiers = availableProfiles(settings, env, selected);
  return {
    profiles: identifiers,
    defaultProfile: selected && identifiers.includes(selected) ? selected : null,
    limits: settings.limits,
    engineVersion: VERSION,
    tushareConfigured: Boolean(env.TUSHARE_TOKEN?.trim()),
    ...routeBindings(current, env),
    ...(current && "reasoning" in current && current.reasoning ? { reasoning: current.reasoning } : {}),
  };
}

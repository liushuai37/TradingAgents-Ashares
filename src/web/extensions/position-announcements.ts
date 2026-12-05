import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import {
  disclosurePageInput, disclosureReader, fetchDisclosurePage, validateDisclosureScope,
  type DisclosureScope,
} from "./position-disclosures.js";

const source = z.literal("anns_d");
const classification = z.enum([
  "risk_warning", "delisting", "investigation", "risk_warning_removed",
  "possible", "progress", "negated", "other",
]);
const address = z.string().refine(value => {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
});
const base = disclosureReader.output;
const notice = base.shape.records.element.omit({ endDate: true, opinion: true }).extend({
  source, classification, priorClassification: classification.nullable(),
  classificationLabel: z.string(), severity: z.enum(["review", "reference"]),
  name: z.string().nullable(), title: z.string().min(1), url: address,
  sourceRef: z.string(), recTime: z.string().nullable(),
});
export const announcementReader = {
  description: "查询本会话策略持仓在研究时点已留存的公司公告标题、来源链接及其版本。标题分类仅提示人工复核。保留原始行，区分来源空窗、缺失和明确修订。",
  output: base.extend({
    coverage: base.shape.coverage.extend({ source }),
    records: z.array(notice).max(20),
  }),
};

export function validateAnnouncements(page: z.infer<typeof announcementReader.output>, scope: DisclosureScope, strategy: string, asOf: string) {
  validateDisclosureScope(page, scope, strategy, asOf);
  for (const row of page.records) {
    if (
      row.cycleId !== page.cycleId || row.sessionId !== scope.sessionId ||
      row.strategy !== strategy || row.symbol !== page.symbol || row.annDate > asOf ||
      (row.openingDate && row.openingDate > asOf) || afterTrigger(row.recordedAt, page.knownAt) ||
      [row.firstSeenAt, row.availableAt, row.rawAvailableAt, row.riskSince].some(t => t && afterTrigger(t, row.recordedAt))
    ) throw new Error("公告记录超出本轮持仓或可知时点。");
    const { raw } = row;
    if (
      raw.ts_code !== row.symbol || ![row.annDate, row.annDate.replaceAll("-", "")].includes(raw.ann_date ?? "") ||
      raw.title !== row.title || raw.url !== row.url || row.sourceRef !== row.url ||
      raw.name !== row.name || raw.rec_time !== row.recTime
    ) throw new Error("公告标识、日期、标题或来源与原始行不一致。");
  }
}

export function registerAnnouncementReader(
  server: McpServer, origin: URL, scope: DisclosureScope, lease: string,
  readJson: (response: Response) => Promise<unknown>,
) {
  server.registerTool("query_position_announcements", {
    description: announcementReader.description,
    inputSchema: disclosurePageInput, outputSchema: announcementReader.output,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args, { signal }) => {
    const { data, asOf } = await fetchDisclosurePage("announcements", args, origin, scope, lease, signal, readJson);
    const page = announcementReader.output.parse(data);
    validateAnnouncements(page, scope, args.strategy, asOf);
    return { structuredContent: page, content: [{ type: "text", text: JSON.stringify(page) }] };
  });
}

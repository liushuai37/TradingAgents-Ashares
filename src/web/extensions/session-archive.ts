import { z } from "zod";
import { AUTOMATIC_TRIGGER } from "../../tools/automatic-trigger.js";
import { COCKPIT } from "../../tools/cockpit-snapshot.js";

// Earlier task databases contain short IDs as well as UUIDs. Both forms occupy one URL segment.
export const archiveId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,35}$/);
export const archiveDay = z.iso.date();
const fields = { sessionId: archiveId, asOf: archiveDay };
const nextOffset = z.int().nonnegative().nullable();
export const archiveSummary = z.object({ ...fields, symbol: z.string(), runCount: z.int().nonnegative() });
export const archiveHistory = z.object({
  ...fields,
  runs: z
    .array(z.object({ runId: archiveId, date: archiveDay, question: z.string(), status: z.string() }))
    .max(20),
  nextOffset,
});
export const archivePage = z.object({
  ...fields,
  runId: archiveId,
  date: archiveDay,
  items: z.array(z.string()).max(20),
  nextOffset,
});

const portfolioFields = {
  ...fields,
  symbol: z.string(),
  knownAt: z.iso.datetime({ offset: true }),
  nextOffset,
};
const amount = z.number().nullable().optional();
const position = z.object({
  scope: z.enum(["account-stock", "account-strategy", "session-stock"]),
  symbol: z.string(),
  quantity: amount,
  strategy: z.string().optional(),
  cost: amount,
  averageCost: amount,
  sellableQuantity: amount,
  dividendCash: amount,
  realized: amount,
  unrealized: amount,
  value: amount,
  weightPct: amount,
  mark: z.object({ price: z.number(), date: archiveDay, source: z.string(), staleDays: z.int() }).optional(),
});
const assets = z.object({
  scope: z.literal("account"),
  currency: z.literal("CNY"),
  openingKnown: z.boolean(),
  unknownRecordedAtCount: z.int().nonnegative().optional(),
  cash: amount,
  netFunding: amount,
  dividendCash: amount,
  totalAssets: amount,
  value: amount,
  cost: amount,
  realized: amount,
  unrealized: amount,
  fees: amount,
  pnl: amount,
});
const trade = z.object({
  scope: z.literal("session"),
  status: z.enum(["active", "superseded", "voided"]),
  versionKnownAt: z.iso.datetime({ offset: true }),
  id: archiveId,
  symbol: z.string(),
  strategy: z.string(),
  side: z.enum(["buy", "sell"]),
  quantity: z.int(),
  price: z.number(),
  fees: z.number(),
  date: archiveDay,
  time: z.string(),
  actualAt: z.string(),
  recordedAt: z.string().nullable(),
  revision: z.int().positive(),
  correctedAt: z.iso.datetime({ offset: true }).nullish(),
  correctionReason: z.string().nullish(),
});
const monitor = z.object({
  scope: z.literal("stock"),
  enabled: z.boolean().nullable(),
  required: z.boolean().nullable(),
  quantity: amount,
  executionStatus: z.string(),
  status: z.string().optional(),
  unknownRecordedAtCount: z.int().optional(),
});

export const archiveTools = {
  query_cycle_records: {
    description: "分页查询本会话在研究截止日及该轮提交时已留存的人工决策、复盘与关闭记录，可取得提案引用的记录编号。",
    output: z.object({
      ...fields, anchorRunId: archiveId, knownAt: z.iso.datetime({ offset: true }), nextOffset,
      records: z.array(z.object({
        id: archiveId, kind: z.enum(["decision","review","close"]), recordedAt: z.iso.datetime({offset:true}),
        asOf: archiveDay.nullable(), researchAsOf: archiveDay.nullable(),
        action: z.enum(["trade","abstain"]).nullable(), path: z.enum(["traded","abstained"]).nullable(),
        note: z.string().max(500),
      })).max(20),
    }),
  },
  query_skill: {
    description: "列出本次运行或同会话历史运行冻结的研究资料。传 materialId 可分段读取原文，将 nextOffset 用于续读。",
    output: z.object({ ...fields, anchorRunId: archiveId, targetRunId: archiveId, date: archiveDay,
      coverage: z.enum(["captured","unrecorded"]), materialId: z.string().nullable(),
      materials: z.array(z.object({id:z.string(), kind:z.enum(["skill","tool","reference"]), label:z.string(),
        owner:z.string(), version:z.string().regex(/^[a-f0-9]{64}$/)})).max(20),
      text:z.string().nullable(), nextOffset }),
  },
  query_automatic_trigger: {
    description: "读取本会话当前运行绑定的自动研究信号与触发证据，包括各研究维度的已知来源和缺失情况。",
    output: z.object({ ...fields, anchorRunId: archiveId, coverage: z.enum(["captured", "unrecorded"]),
      trigger: AUTOMATIC_TRIGGER.nullable() }),
  },
  query_cockpit_snapshot: {
    description: "查询本轮选定并保存的驾驶舱市场与账户摘要，缺少留存时返回 unrecorded。",
    output:z.object({...fields, coverage:z.enum(["captured","unrecorded"]), observation:COCKPIT.nullable()}),
  },
  query_session: { description: "读取当前研究会话及截至观察日可查的历史运行数。", output: archiveSummary },
  query_session_history: {
    description: "分页查看本会话的历史问题、研究日和运行编号，供后续查阅证据。",
    output: archiveHistory,
  },
  query_reports: {
    description: "按本会话的历史运行编号获取原报告 JSON 片段，按 items 顺序拼接，nextOffset 可续页。",
    output: archivePage,
  },
  query_evidence: {
    description: "按本会话的历史运行编号获取原证据 JSON 片段，按 items 顺序拼接，nextOffset 可续页。",
    output: archivePage,
  },
  query_positions: {
    description:
      "按当前研究股票读取账户汇总、策略持仓和本会话归属数量。仅含本轮提交时已登记且观察日已发生的交易。",
    output: z.object({ ...portfolioFields, scope: z.literal("stock"), items: z.array(position).max(20) }),
  },
  query_account_assets: {
    description: "读取当前数据模式账户的资金和净资产汇总，缺少期初或估值时字段可为空。",
    output: z.object({ ...portfolioFields, scope: z.literal("account"), items: z.array(assets).max(1) }),
  },
  query_trades: {
    description: "分页读取本会话可见的有效成交，voidedCount 为已作废笔数。传 includeVoided=true 可列出作废记录编号，传 tradeId 可逐版核对原始成交、改价或作废理由、版本和登记时间。作废行保留作废前的成交明细。",
    output: z.object({ ...portfolioFields, scope: z.literal("session"), tradeId: archiveId.nullable(),
      voidedCount: z.int().nonnegative().nullable(), items: z.array(trade).max(20) }),
  },
  query_monitor_status: {
    description: "读取本股在研究时点的持仓监控义务、已登记开关和执行状态。缺少历史执行证据时显示未核实。",
    output: z.object({ ...portfolioFields, scope: z.literal("stock"), items: z.array(monitor).max(1) }),
  },
};

export function archiveScope(env: NodeJS.ProcessEnv) {
  return {
    sessionId: archiveId.parse(env.RESEARCH_SESSION_ID),
    anchor: archiveId.parse(env.RESEARCH_RUN_ID),
    asOf: archiveDay.parse(env.RESEARCH_AS_OF),
  };
}

export const proposalReceipt = z.object({
  id: archiveId,
  sessionId: archiveId,
  runId: archiveId,
  operation: z.enum(["record_trade", "correct_trade", "record_cash_flow", "record_distribution", "record_decision", "record_review", "close_research_cycle", "set_stop_loss", "set_take_profit", "set_dynamic_exit"]),
  status: z.enum(["pending", "confirmed", "rejected", "expired"]),
  requestedAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  resultId: archiveId.nullable(),
});
export const proposalTools = {
  record_distribution: "按用户提供的券商流水、登记日、到账日、实际净现金及送转股数提交分配提案。先用 preview_distribution 核对各策略权益，用户在会话页确认后才记账。",
  set_dynamic_exit: "按用户指示为本会话策略持仓提交动态退出监控草稿。先用 query_dynamic_exit 取得实例及 revision；引用研究报告时用 query_exit_sources 选择证据。仅用户确认后启用提醒。",
  set_stop_loss: "按用户指示对本会话持仓策略的未复权人民币止损价提出变更。先读取当前规则的 expectedRevision，price=null 表示撤销止损。仅在用户确认后更新监控。",
  set_take_profit: "按用户指示对本会话持仓策略的未复权人民币止盈价提出变更。先读取当前规则的 expectedRevision，price=null 表示撤销止盈。仅在用户确认后更新监控。",
  record_decision: "根据用户给出的交易或放弃交易决定、理由和所据报告，写入待用户确认的会话决策草稿。",
  record_review: "为所选决策提交复盘草稿，列出算法、研究规则、分析与执行四项判断。未交易的验证要引用后续研究。须经用户确认。",
  close_research_cycle: "请求用户复核并关闭已完成复盘的会话。须给出复盘编号和理由，用户阅读新增报告并确认后才能归档。",
  record_trade:
    "根据用户提供的完整实际成交资料创建待核对提案。成交时间按上海时区。缺少方向、数量、价格、费用、时间或归属策略时先向用户核实。待用户在会话页确认后才登记成交。",
  correct_trade:
    "按用户指示更正本会话一笔已登记成交。先用 query_trades 读取 tradeId 和当前 revision。提供更正理由及完整替换成交，作废时传 replacement=null。待用户在会话页确认后才生效。",
  record_cash_flow:
    "根据用户提供的完整人民币资金流水创建待核对提案。缺少金额、日期、类型或事由时先向用户核实。待用户在会话页确认后才写入台账。",
};

export const editMaterialDescription =
  "按用户的修改指示提交文字资料草稿。须提供资料编号、当前版本、完整新正文及理由，供用户核对后生效。";
export const editMaterialReceipt = z.object({
  id: archiveId, sessionId: archiveId, runId: archiveId, materialId: z.string(),
  baseVersion: z.string().regex(/^[0-9a-f]{64}$/), reason: z.string(),
  status: z.enum(["pending","confirmed","rejected"]), requestedAt: z.string(), decidedAt: z.string().nullable(),
  resultVersion: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});

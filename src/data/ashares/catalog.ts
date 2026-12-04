import { addDays, dayOf, earlierDate, isCalendarDate } from "../../contracts/dates.js";
import { DataError } from "../errors.js";
import { calendarExchange } from "./exchanges.js";
import { instrumentCodes } from "./symbols.js";

type Scope = "stock" | "market" | "index" | "industry";
type WindowKind =
  | "daily"
  | "calendar"
  | "single"
  | "current"
  | "disclosure"
  | "statement"
  | "period"
  | "dividend";

// docId refers to https://tushare.pro/document/2?doc_id=<id>. Field names and units are the native Pro schema.
function dataset(
  label: string,
  category: string,
  docId: number,
  scope: Scope,
  window: WindowKind,
  dateField: string | null,
  fields: string,
  description: string,
) {
  return { label, category, docId, scope, window, dateField, fields: fields.split(" "), description };
}

const barFields = "ts_code trade_date open high low close pre_close change pct_chg vol amount";
const statementFields = "ts_code ann_date f_ann_date end_date report_type comp_type";
const holderFields = "ts_code ann_date end_date holder_name hold_amount hold_ratio hold_float_ratio";
const holderDescription = "按公告日筛选；end_date 为持股统计期末。hold_amount 为股，比例为 %。";

export const TUSHARE_DATASETS = {
  stock_basic: dataset(
    "上市股票概况",
    "基础",
    25,
    "stock",
    "current",
    null,
    "ts_code symbol name area industry market exchange list_status list_date",
    "当前在市股票的名称、地域、行业与板块。无历史版本，仅可在上海当日查询当前概况。",
  ),
  trade_cal: dataset(
    "沪深交易日历",
    "基础",
    26,
    "market",
    "calendar",
    "cal_date",
    "exchange cal_date is_open pretrade_date",
    "按自然日查询上交所（SSE）或深交所（SZSE）交易日历。is_open 为 0/1，上个交易日允许为空。",
  ),
  daily: dataset(
    "个股未复权日线",
    "行情",
    27,
    "stock",
    "daily",
    "trade_date",
    barFields,
    "交易日 15–16 点入库。OHLC 单位元，成交量 vol 为手，amount 为千元，pct_chg 为 %。停牌日可能无记录。",
  ),
  daily_basic: dataset(
    "每日估值与交易指标",
    "估值",
    32,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date close turnover_rate volume_ratio pe pe_ttm pb ps_ttm dv_ttm total_mv circ_mv",
    "交易日 15–17 点更新。换手率及股息率为 %，总市值和流通市值为万元。估值倍数允许为空。",
  ),
  adj_factor: dataset(
    "复权因子",
    "行情",
    28,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date adj_factor",
    "盘前约 9:15–9:20 更新。使用当日已记录的无量纲复权因子，可与同日未复权价对照。",
  ),
  limit_list_d: dataset(
    "涨跌停与炸板记录",
    "行情",
    298,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date close first_time last_time open_times limit_times limit",
    "2020 年起的日终统计，不含 ST 股。U、D、Z 分别表示涨停、跌停、炸板；开板次数、连板数及封板时间按供应商披露，空值表示未知。",
  ),
  stk_limit: dataset(
    "个股涨跌停价",
    "行情",
    183,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date pre_close up_limit down_limit",
    "交易日约 9 点更新。昨收、涨停价和跌停价单位均为元。",
  ),
  suspend_d: dataset(
    "每日停复牌",
    "行情",
    214,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date suspend_type suspend_timing",
    "S 为停牌，R 为复牌。suspend_timing 为可空的日内时间段文本。",
  ),
  fina_indicator: dataset(
    "财务指标",
    "财务",
    79,
    "stock",
    "period",
    "ann_date",
    "ts_code ann_date end_date eps bps grossprofit_margin netprofit_margin roe roa debt_to_assets",
    "按公告日筛选，end_date 为报告期。每股指标为元；毛利率、净利率、ROE、ROA 和资产负债率为 %。",
  ),
  income: dataset(
    "利润表",
    "财务",
    33,
    "stock",
    "statement",
    "f_ann_date",
    `${statementFields} total_revenue revenue operate_profit total_profit n_income n_income_attr_p basic_eps`,
    "按披露日期筛选，含实际公告日与报表类型。金额为元，基本每股收益为元/股。",
  ),
  balancesheet: dataset(
    "资产负债表",
    "财务",
    36,
    "stock",
    "statement",
    "f_ann_date",
    `${statementFields} money_cap accounts_receiv inventories total_cur_assets total_assets total_cur_liab total_liab total_hldr_eqy_exc_min_int`,
    "按披露日期筛选；资产、负债和归母权益等期末余额单位为元，字段取决于企业类型。",
  ),
  cashflow: dataset(
    "现金流量表",
    "财务",
    44,
    "stock",
    "statement",
    "f_ann_date",
    `${statementFields} c_fr_sale_sg n_cashflow_act n_cashflow_inv_act n_cash_flows_fnc_act n_incr_cash_cash_equ`,
    "按披露日期筛选，经营、投资、筹资现金流量净额及现金净增加额单位为元。",
  ),
  forecast: dataset(
    "业绩预告",
    "财务",
    45,
    "stock",
    "disclosure",
    "ann_date",
    "ts_code ann_date end_date type p_change_min p_change_max net_profit_min net_profit_max",
    "按本次预告公告日筛选，报告期可以在公告日之后；净利润上下限为万元，变动幅度为 %。",
  ),
  express: dataset(
    "业绩快报",
    "财务",
    46,
    "stock",
    "disclosure",
    "ann_date",
    "ts_code ann_date end_date revenue operate_profit total_profit n_income total_assets diluted_eps diluted_roe",
    "按快报公告日筛选，营业收入、利润和资产为元，摊薄每股收益为元，摊薄净资产收益率为 %。",
  ),
  moneyflow: dataset(
    "个股资金流向",
    "资金",
    170,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date buy_sm_amount sell_sm_amount buy_md_amount sell_md_amount buy_lg_amount sell_lg_amount buy_elg_amount sell_elg_amount net_mf_amount",
    "按成交单规模分类的主动买卖金额和净流入金额，单位为万元。",
  ),
  margin_detail: dataset(
    "个股融资融券",
    "资金",
    59,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date rzye rqye rzmre rzche rqyl rqmcl rzrqye",
    "约次日 8:30 更新，深北市场周五数据延至周一。余额、融资买入额、偿还额为元；融券余量和卖出量为股。",
  ),
  top_list: dataset(
    "单日龙虎榜",
    "资金",
    106,
    "stock",
    "single",
    "trade_date",
    "ts_code trade_date close pct_change turnover_rate amount l_buy l_sell net_amount reason",
    "仅接受单个交易日。成交额及买卖金额为元，涨跌幅和换手率为 %；同一标的可能有多种上榜原因。",
  ),
  top10_holders: dataset(
    "十大股东",
    "股东",
    61,
    "stock",
    "period",
    "ann_date",
    holderFields,
    holderDescription,
  ),
  top10_floatholders: dataset(
    "十大流通股东",
    "股东",
    62,
    "stock",
    "period",
    "ann_date",
    holderFields,
    holderDescription,
  ),
  stk_holdernumber: dataset(
    "股东户数",
    "股东",
    166,
    "stock",
    "disclosure",
    "ann_date",
    "ts_code ann_date end_date holder_num",
    "按公告日筛选，不定期披露；end_date 为统计截止日，单位为户。",
  ),
  dividend: dataset(
    "已公告实施的分红送股",
    "公司行动",
    103,
    "stock",
    "dividend",
    "imp_ann_date",
    "ts_code end_date ann_date div_proc imp_ann_date stk_div cash_div cash_div_tax record_date ex_date pay_date",
    "仅展示实施公告日已到达的方案。现金分红为元/股，送转为股/股；尚未到来的登记、除息、派息日期留空。",
  ),
  index_daily: dataset(
    "指数日线",
    "指数",
    95,
    "index",
    "daily",
    "trade_date",
    barFields,
    "指数 OHLC 为点，成交量为手，成交额为千元。通常约 18 点更新；部分指数次日下午入库，.CSI 和 .CNI 保守滞后一日。",
  ),
  index_weight: dataset(
    "指数成分及权重",
    "指数",
    96,
    "index",
    "daily",
    "trade_date",
    "index_code con_code trade_date weight",
    "按指数代码和交易日期查询月度成分，weight 为 %。行数上限可能截断成分表。",
  ),
  sw_daily: dataset(
    "申万指数日线（含行业）",
    "行业",
    327,
    "industry",
    "daily",
    "trade_date",
    "ts_code trade_date name open high low close pct_change vol amount pe pb",
    "约 18:30 更新。可按申万行业名称或指数代码查询，例如银行 801780.SI。价格为指数点位，成交量为万股，成交额为万元，涨跌幅为 %。",
  ),
  anns_d: dataset(
    "上市公司公告",
    "公告与研报",
    176,
    "stock",
    "disclosure",
    "ann_date",
    "ts_code ann_date rec_time title",
    "按公告日期和已知发布时间筛选标题。接口约每两小时更新，需单独授权。",
  ),
  report_rc: dataset(
    "券商盈利预测",
    "公告与研报",
    292,
    "stock",
    "disclosure",
    "report_date",
    "ts_code report_date create_time report_title org_name quarter rating eps pe np min_price max_price",
    "卖方研报日与数据更新时间均须在截止日以内。quarter 为预测期文本，净利润为万元，每股收益和目标价为元。",
  ),
  block_trade: dataset(
    "个股大宗交易",
    "资金",
    161,
    "stock",
    "daily",
    "trade_date",
    "ts_code trade_date price vol amount buyer seller",
    "单笔成交价为元/股，成交量为万股，成交额为万元，附买卖营业部。",
  ),
  repurchase: dataset(
    "单日股票回购进度",
    "公司行动",
    124,
    "stock",
    "single",
    "ann_date",
    "ts_code ann_date end_date proc vol amount high_limit low_limit",
    "仅查询一个公告日，从当日公告提取该股有统计截止日的实施或完成记录。回购量为股、金额为元、价格为元/股。",
  ),
  fina_audit: dataset(
    "财务审计意见",
    "财务",
    80,
    "stock",
    "disclosure",
    "ann_date",
    "ts_code ann_date end_date audit_result audit_fees audit_agency",
    "按公告日查询会计师事务所、审计意见和可空的审计费用（元）。",
  ),
};

export type TushareDataset = keyof typeof TUSHARE_DATASETS;
type Definition = (typeof TUSHARE_DATASETS)[TushareDataset];
type Query = { symbol?: string; asOf: string; from: string; to: string };
type Row = Record<string, unknown>;

function invalid(reason: string): never {
  throw new DataError("invalid", reason, { source: "Tushare" });
}

function definitionFor(key: string): Definition {
  if (!Object.hasOwn(TUSHARE_DATASETS, key)) invalid("未知的 Tushare 研究数据集。");
  return TUSHARE_DATASETS[key as TushareDataset];
}

export function defaultDatasetFrom(dataset: string, asOf: string): string {
  if (!isCalendarDate(asOf)) invalid("截止日须为 YYYY-MM-DD。");
  const { window } = definitionFor(dataset);
  if (window === "single" || window === "current") return asOf;
  if (
    dataset !== "anns_d" &&
    dataset !== "report_rc" &&
    ["period", "disclosure", "statement", "dividend"].includes(window)
  )
    return addDays(asOf, -365);
  return addDays(asOf, dataset === "index_weight" ? -60 : -30);
}

function requestScope(def: Definition, symbol: string | undefined): Record<string, string> {
  if (def.scope === "market") {
    const exchange = calendarExchange(symbol);
    if (!exchange) invalid("沪深交易日历支持 SSE、SZSE 或沪深股票代码。");
    return { exchange };
  }
  if (!symbol || !instrumentCodes[def.scope].test(symbol))
    invalid(`${def.label}需要单个有效证券或指数代码。`);
  return { [def.fields[0] === "index_code" ? "index_code" : "ts_code"]: symbol };
}

/** Validate provider date cells before comparing their YYYYMMDD representation; null stays unknown. */
function recordDay(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) return;
  if (isCalendarDate(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`)) return value;
}

function timestampDay(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(value);
  if (!match?.[1] || !isCalendarDate(match[1])) return;
  if (!match[2]) return match[1].replaceAll("-", "");
  const millis = Date.parse(value.replace(" ", "T"));
  if (Number.isFinite(millis)) return dayOf(new Date(millis + 8 * 3_600_000)).replaceAll("-", "");
}

function disclosureDay(row: Row, def: Definition, cutoff: string): string | undefined {
  if (def.window === "current")
    return recordDay(row.list_date) && String(row.list_date) <= cutoff ? cutoff : undefined;
  if (
    def.window === "dividend" &&
    (row.div_proc !== "实施" ||
      (row.ann_date != null && (!recordDay(row.ann_date) || String(row.ann_date) > cutoff)))
  )
    return;
  if (def.window === "statement") {
    // Both fields represent disclosed versions. A missing actual date may fall back to the announced date.
    const ann = recordDay(row.ann_date);
    if (!ann) return;
    if (row.f_ann_date == null || row.f_ann_date === "") return ann;
    const actual = recordDay(row.f_ann_date);
    if (actual) return actual.localeCompare(ann) > 0 ? actual : ann;
    return;
  }
  if (def.dateField) return recordDay(row[def.dateField]);
}

function dateParams(def: Definition, start: string, end: string): Record<string, string> {
  if (def.window === "current") return { list_status: "L" };
  if (def.window === "dividend") return {};
  if (def.window === "single" && start !== end) invalid(`${def.label}仅可查询一天，请传相同的起止日。`);
  if (def.window === "single" && def.dateField === "ann_date") return { ann_date: end };
  if ((def.window === "daily" || def.window === "single") && start === end) return { trade_date: end };
  // Period APIs use reporting dates; statements may have an earlier nominal date than their actual release.
  if (def.window === "period" || def.window === "statement") return { end_date: end };
  return { start_date: start, end_date: end };
}

function publishedBy(dataset: string, row: Row, day: string, asOf: string): boolean {
  if (dataset === "stock_basic") return row.list_status === "L";
  if (dataset === "repurchase") {
    const period = recordDay(row.end_date);
    return Boolean(period && period <= day && (row.proc === "实施" || row.proc === "完成"));
  }
  if (dataset === "report_rc" || (dataset === "anns_d" && row.rec_time != null)) {
    const stamp = timestampDay(dataset === "report_rc" ? row.create_time : row.rec_time);
    return Boolean(stamp && stamp <= asOf.replaceAll("-", ""));
  }
  const ticker = String(row.ts_code);
  if (dataset === "margin_detail" || (dataset === "index_daily" && /\.(CSI|CNI)$/.test(ticker))) {
    const date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
    const friday = new Date(`${date}T00:00:00Z`).getUTCDay() === 5;
    const mondayRelease = dataset === "margin_detail" && friday && /\.(SZ|BJ)$/.test(ticker);
    return addDays(date, mondayRelease ? 3 : 1) <= asOf;
  }
  return true;
}

export function planDataset(dataset: string, input: Query) {
  const def = definitionFor(dataset);
  const today = dayOf(new Date(Date.now() + 8 * 3_600_000));
  if (![input.from, input.to, input.asOf].every(isCalendarDate) || input.asOf > today)
    invalid("请输入有效日期，研究截止日不得晚于上海当地日期。");
  const to = earlierDate(input.to, input.asOf) ?? input.asOf;
  if (input.from > to) invalid("查询区间须在研究截止日以内。");
  if (def.window === "current" && to !== today)
    throw new DataError("unsupported", "股票概况只提供当前在市股票的快照，不能用于历史日期。", {
      source: "Tushare",
    });
  const scope = requestScope(def, input.symbol?.trim().toUpperCase());
  const start = input.from.replaceAll("-", "");
  const end = to.replaceAll("-", "");
  const params = { ...(dataset === "repurchase" ? {} : scope), ...dateParams(def, start, end) };
  const scopeFields = Object.entries(scope);
  const select = (rows: Row[]): Row[] => {
    const selected: { day: string; row: Row }[] = [];
    for (const row of rows) {
      if (!scopeFields.every(([key, value]) => row[key] === value)) continue;
      const day = disclosureDay(row, def, end);
      if (!day || day < start || day > end || !publishedBy(dataset, row, day, input.asOf)) continue;
      const projected: Row = Object.fromEntries(def.fields.map((field) => [field, row[field] ?? null]));
      if (def.window === "dividend") {
        for (const field of ["record_date", "ex_date", "pay_date"]) {
          const date = recordDay(projected[field]);
          if (!date || date > end) projected[field] = null;
        }
      }
      selected.push({ day, row: projected });
    }
    return selected.sort((a, b) => b.day.localeCompare(a.day)).map(({ row }) => row);
  };
  return { api_name: dataset, params, fields: [...def.fields], select };
}

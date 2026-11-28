import type { Cell, DatasetResult } from "../../src/data/ashares/datasets";
import { candlesFor } from "./evidence-bars";

const fields: Record<string, string> = {
  ts_code: "证券代码",
  symbol: "股票代码",
  name: "名称",
  area: "地域",
  industry: "行业",
  market: "板块",
  exchange: "交易所",
  list_status: "上市状态",
  list_date: "上市日期",
  cal_date: "日历日期",
  is_open: "是否开市（1/0）",
  pretrade_date: "上个交易日",
  trade_date: "交易日期",
  open: "开盘价（元）",
  high: "最高价（元）",
  low: "最低价（元）",
  close: "收盘价（元）",
  pre_close: "昨收（元）",
  change: "涨跌额（元）",
  pct_chg: "涨跌幅（%）",
  pct_change: "涨跌幅（%）",
  vol: "成交量（手）",
  amount: "成交金额（千元）",
  turnover_rate: "换手率（%）",
  volume_ratio: "量比",
  pe: "市盈率（倍）",
  pe_ttm: "滚动市盈率（倍）",
  pb: "市净率（倍）",
  ps_ttm: "滚动市销率（倍）",
  dv_ttm: "滚动股息率（%）",
  total_mv: "总市值（万元）",
  circ_mv: "流通市值（万元）",
  adj_factor: "复权因子",
  up_limit: "涨停价（元）",
  first_time: "首次封板时间",
  last_time: "最后封板时间",
  open_times: "开板次数",
  limit_times: "连板数",
  limit: "涨跌停状态（U 涨停、D 跌停、Z 炸板）",
  down_limit: "跌停价（元）",
  suspend_type: "停复牌类型",
  suspend_timing: "停牌时段",
  ann_date: "公告日期",
  end_date: "报告期末",
  f_ann_date: "实际公告日",
  report_type: "报表类型",
  comp_type: "公司类型",
  eps: "每股收益（元）",
  bps: "每股净资产（元）",
  grossprofit_margin: "毛利率（%）",
  netprofit_margin: "净利率（%）",
  roe: "净资产收益率（%）",
  roa: "总资产报酬率（%）",
  debt_to_assets: "资产负债率（%）",
  total_revenue: "营业总收入（元）",
  revenue: "营业收入（元）",
  operate_profit: "营业利润（元）",
  total_profit: "利润总额（元）",
  n_income: "净利润（元）",
  n_income_attr_p: "归母净利润（元）",
  basic_eps: "基本每股收益（元）",
  money_cap: "货币资金（元）",
  accounts_receiv: "应收账款（元）",
  inventories: "存货（元）",
  total_cur_assets: "流动资产合计（元）",
  total_assets: "资产总计（元）",
  total_cur_liab: "流动负债合计（元）",
  total_liab: "负债合计（元）",
  total_hldr_eqy_exc_min_int: "归母权益（元）",
  c_fr_sale_sg: "销售商品与提供劳务收到的现金（元）",
  n_cashflow_act: "经营现金流净额（元）",
  n_cashflow_inv_act: "投资现金流净额（元）",
  n_cash_flows_fnc_act: "筹资现金流净额（元）",
  n_incr_cash_cash_equ: "现金及等价物净增加额（元）",
  type: "预告类型",
  p_change_min: "净利润变动下限（%）",
  p_change_max: "净利润变动上限（%）",
  net_profit_min: "预测净利润下限（万元）",
  net_profit_max: "预测净利润上限（万元）",
  diluted_eps: "摊薄每股收益（元）",
  diluted_roe: "摊薄净资产收益率（%）",
  buy_sm_amount: "小单买入额（万元）",
  sell_sm_amount: "小单卖出额（万元）",
  buy_md_amount: "中单买入额（万元）",
  sell_md_amount: "中单卖出额（万元）",
  buy_lg_amount: "大单买入额（万元）",
  sell_lg_amount: "大单卖出额（万元）",
  buy_elg_amount: "特大单买入额（万元）",
  sell_elg_amount: "特大单卖出额（万元）",
  net_mf_amount: "净流入额（万元）",
  rzye: "融资余额（元）",
  rqye: "融券余额（元）",
  rzmre: "融资买入额（元）",
  rzche: "融资偿还额（元）",
  rqyl: "融券余量（股）",
  rqmcl: "融券卖出量（股）",
  rzrqye: "融资融券余额（元）",
  l_buy: "龙虎榜买入额（元）",
  l_sell: "龙虎榜卖出额（元）",
  net_amount: "龙虎榜净买入额（元）",
  reason: "上榜原因",
  holder_name: "股东名称",
  hold_amount: "持股数（股）",
  hold_ratio: "占总股本（%）",
  hold_float_ratio: "占流通股本（%）",
  holder_num: "股东户数（户）",
  div_proc: "分红进度",
  imp_ann_date: "实施公告日",
  stk_div: "每股送转（股）",
  cash_div: "每股税后分红（元）",
  cash_div_tax: "每股税前分红（元）",
  record_date: "股权登记日",
  ex_date: "除权除息日",
  pay_date: "派息日",
  index_code: "指数代码",
  con_code: "成分股代码",
  weight: "权重（%）",
  rec_time: "发布时间",
  title: "公告标题",
  report_date: "研报日期",
  create_time: "数据更新时间",
  report_title: "研报标题",
  org_name: "机构",
  quarter: "预测报告期",
  rating: "评级",
  np: "预测净利润（万元）",
  min_price: "最低目标价（元）",
  max_price: "最高目标价（元）",
  price: "成交价（元）",
  buyer: "买方营业部",
  seller: "卖方营业部",
  proc: "回购进度",
  high_limit: "最高回购价（元）",
  low_limit: "最低回购价（元）",
  audit_result: "审计意见",
  audit_fees: "审计费用（元）",
  audit_agency: "审计机构",
};

const indexPrices = {
  open: "开盘点位",
  high: "最高点位",
  low: "最低点位",
  close: "收盘（点）",
  pre_close: "昨收（点）",
  change: "涨跌点数",
};
const overrides: Record<string, Record<string, string>> = {
  index_daily: indexPrices,
  sw_daily: { ...indexPrices, vol: "成交量（万股）", amount: "成交金额（万元）" },
  index_weight: { trade_date: "权重日期" },
  top_list: { amount: "总成交金额（元）" },
  block_trade: { vol: "成交量（万股）", amount: "成交金额（万元）" },
  repurchase: { vol: "回购数量（股）", amount: "回购金额（元）", end_date: "统计截止日" },
  dividend: { end_date: "分红年度" },
  stk_holdernumber: { end_date: "统计截止日" },
  report_rc: { eps: "预测每股收益（元）", pe: "预测市盈率（倍）" },
};

export function fieldLabel(dataset: string, field: string) {
  return overrides[dataset]?.[field] ?? fields[field] ?? field;
}

export const chartUnits: Record<string, { price: string; volume: string; precision: number }> = {
  daily: { price: "元", volume: "手", precision: 2 },
  index_daily: { price: "点", volume: "手", precision: 4 },
  sw_daily: { price: "点", volume: "万股", precision: 4 },
};
export const trendFields: Record<string, string[]> = {
  daily_basic: ["pe_ttm", "pe", "pb", "total_mv", "turnover_rate", "volume_ratio"],
  moneyflow: ["net_mf_amount", "buy_lg_amount", "sell_lg_amount", "buy_elg_amount", "sell_elg_amount"],
  margin_detail: ["rzrqye", "rzye", "rqye", "rzmre", "rqmcl"],
  adj_factor: ["adj_factor"],
  stk_limit: ["up_limit", "down_limit", "pre_close"],
};

function number(value: Cell | undefined) {
  return typeof value === "number" ? value : null;
}

function chronological(result: DatasetResult) {
  const day = result.fields.indexOf("trade_date");
  return result.rows
    .flatMap((row) => {
      const value = row[day];
      if (typeof value !== "string" || !/^\d{8}$/.test(value)) return [];
      return [{ date: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`, row }];
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function datasetCandles(result: DatasetResult) {
  const pos = (field: string) => result.fields.indexOf(field);
  const bars = chronological(result).map(({ row, date }) => ({
    date,
    open: number(row[pos("open")]),
    high: number(row[pos("high")]),
    low: number(row[pos("low")]),
    close: number(row[pos("close")]),
    volume: number(row[pos("vol")]),
  }));
  return candlesFor(bars);
}

export function trendPoints(result: DatasetResult, metric: string) {
  const pos = result.fields.indexOf(metric);
  const sorted = chronological(result);
  return { dates: sorted.map((p) => p.date), values: sorted.map((p) => number(p.row[pos])) };
}

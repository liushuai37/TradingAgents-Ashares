export type MinutePollingPlanData = {
  scope: "all" | "explicit";
  configuredStocks: number | null;
  listedStocks: number;
  openStocks: number;
  unknownCalendarStocks: number;
  mode: string;
  api: string | null;
  batchSize: number | null;
  accounts: number;
  quotaGroups: number;
  workers: number;
  requestsPerRound: number | null;
  requestsPerDay: number | null;
  minuteCeiling: number | null;
  dayCeiling: number | null;
  assessment: string;
  venues: { exchange: string; calendar: string; listedStocks: number; requestsPerRound: number | null }[];
};

const modes: Record<string, string> = {
  disabled: "自动采集已关闭",
  close_backfill_only: "仅执行收盘补录",
  enabled: "已启用自动采集",
};
const assessments: Record<string, string> = {
  no_listings: "所选日期未匹配上市登记",
  closed: "已匹配股票均休市",
  no_eligible_api: "缺少同时满足凭据、接口权限配置和分钟时间标记要求的账号",
  insufficient: "已知开市范围的最低请求量超出配置额度",
  calendar_incomplete: "部分交易所日历待核实",
  within_ceiling: "已知开市范围的最低请求量在配置额度内",
};
const exchanges: Record<string, string> = { SSE: "上交所", SZSE: "深交所", BSE: "北交所" };
const calendars: Record<string, string> = { open: "开市", closed: "休市", unknown: "待核实" };
const number = new Intl.NumberFormat("zh-CN");
const count = (value: number | null) => (value === null ? "—" : number.format(value));

export function MinutePollingPlan({ plan }: { plan: MinutePollingPlanData }) {
  return (
    <details className="collection-attempts">
      <summary>分钟轮询配置与额度 · {modes[plan.mode] ?? plan.mode}</summary>
      <p>
        当前配置{plan.scope === "all" ? "覆盖本地全市场目录" : `指定 ${count(plan.configuredStocks)} 只股票`}
        。 在所选日期匹配 {count(plan.listedStocks)} 只上市股票，其中 {count(plan.openStocks)} 只确认开市，
        {count(plan.unknownCalendarStocks)} 只的日历待核实。{assessments[plan.assessment] ?? plan.assessment}
        。
      </p>
      {plan.api && (
        <>
          <p>
            接口 <code>{plan.api}</code>，每批最多 {count(plan.batchSize)} 只。按交易所分别组批，每轮至少{" "}
            {count(plan.requestsPerRound)} 次，按 240 个闭合分钟估算为 {count(plan.requestsPerDay)} 次。
          </p>
          <p>
            当前装载 {count(plan.accounts)} 个可用于该接口的账号，共 {count(plan.quotaGroups)} 个额度组， 最多{" "}
            {count(plan.workers)} 个并发任务。独占额度时的配置上限为每分钟 {count(plan.minuteCeiling)} 次、
            每日 {count(plan.dayCeiling)} 次。其他采集、补缺及重试也会占用额度。
          </p>
        </>
      )}
      <div className="collection-table-scroll">
        <table className="collection-table">
          <caption>所选交易日的轮询范围，按当前配置估算。实收行情见分钟回执。</caption>
          <thead>
            <tr>
              {["交易所", "日历", "匹配股票", "每轮最低请求数"].map((title) => (
                <th key={title} scope="col">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {plan.venues.map((v) => (
              <tr key={v.exchange}>
                <th scope="row">{exchanges[v.exchange] ?? v.exchange}</th>
                <td>{calendars[v.calendar] ?? v.calendar}</td>
                <td>{count(v.listedStocks)}</td>
                <td>{count(v.requestsPerRound)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

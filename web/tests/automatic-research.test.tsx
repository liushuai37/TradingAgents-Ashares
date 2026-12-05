import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AutomaticResearch, SignalHistory, TriggerConditions } from "../src/frameworks/AutomaticResearch";
import { TriggerFacts } from "../src/frameworks/AutomaticTriggerEvidence";

test("stock monitoring does not mount the rule editor or request history until opened", () => {
  const html = renderToStaticMarkup(<AutomaticResearch symbol="601398.SH" />);
  expect(html).toContain("自动研究规则与触发记录");
  expect(html).not.toContain("保存规则");
  expect(html).not.toContain("正在读取自动研究规则");
});

test("an accepted event links to its run and session separately, and shows mail retries", () => {
  const html = renderToStaticMarkup(<SignalHistory rules={[]} events={[{
    id: "seen-a", ruleId: "rule-a", kind: "strokes", operation: "confirmed", status: "queued",
    detectedAt: "2026-12-02T02:03:04Z", runId: "run-a", sessionId: "session-a",
    runStatus: "succeeded", notificationStatus: "retry",
  }, {
    id: "seen-b", ruleId: "rule-b", kind: "segments", operation: "withdrawn", status: "budget",
    detectedAt: "2026-12-02T02:10:00Z", reason: "超出当日研究次数",
  }]} />);
  for (const value of ["10:03:04", "笔 · 已确认", "线段 · 已撤回", "超出当日研究次数", "等待重试",
    "#task=run-a&amp;view=report", "#view=sessions&amp;session=session-a&amp;run=run-a"]) expect(html).toContain(value);
  expect(html.match(/view=report/g)).toHaveLength(1);
});

test("automatic run shows the frozen trigger and links back to the original evidence only inside its own scope", () => {
  const day = "2026-12-02";
  const identity = {symbol:"601398.SH", mode:"offline" as const, sessionId:"sid", runId:"rid", asOf:day, eventId:"eid"};
  const trigger = {
    id:"eid", mode:"offline" as const, strategy:"工行策略", sourceObservationId:"digest",
    signal:{symbol:identity.symbol, tradeDate:day, kind:"strokeCenters", operation:"confirmed",
      confirmedAt:day+"T10:00:00+08:00", knownAt:day+"T10:01:00+08:00",
      sourceRef:{dataVersion:"r2", objectId:"c1", ruleVersion:"v1"}},
    frameworks:[{instanceId:"i1",frameworkId:"chanlun",period:"1m",triggered:false,status:"missing"}],
    dimensions:[{dimension:"news",label:"新闻",status:"captured",sources:[{runId:"old-run",asOf:day,evidence:"e/1",source:"测试来源",summary:"当时报道"}]},
      {dimension:"policy",label:"政策",status:"missing",sources:[]}],
  };
  const data = {sessionId:"sid",anchorRunId:"rid",asOf:day,coverage:"captured",trigger};
  const html = renderToStaticMarkup(<TriggerFacts identity={identity} data={data}/>);
  for (const label of ["笔级中枢", "未触发", "当时缺少观察", "当时缺少可引用资料", "当时报道", "#task=old-run&amp;view=report&amp;evidence=e%2F1",
    "/api/research/sessions/sid/runs/rid/trigger-observation"])
    expect(html).toContain(label);
  for (const patch of [{sessionId:"other"},{eventId:"other"},{asOf:"2026-12-01"},{symbol:"600000.SH"}]) {
    const result = renderToStaticMarkup(<TriggerFacts identity={{...identity,...patch}} data={data}/>);
    expect(result).toContain("不匹配");
    expect(result).not.toContain("当时报道");
  }
});

test("each triggering instance defaults to every layer and action and keeps its own condition", () => {
  const instance = {instanceId:"a",symbol:"601398.SH",samplingPeriod:"1m" as const,enabled:true};
  const html = renderToStaticMarkup(<TriggerConditions ids={["a","b"]} instances={[instance,{...instance,instanceId:"b"}]}
    values={{a:{kinds:["strokes"],operations:["confirmed"]}}} onChange={()=>{}}/>);
  const groups = html.split("<legend>").slice(1);
  expect(groups).toHaveLength(2);
  expect(groups[0]?.match(/checked=""/g)).toHaveLength(2);
  expect(groups[0]?.match(/disabled=""/g)).toHaveLength(2);
  expect(groups[1]?.match(/checked=""/g)).toHaveLength(9);
  expect(groups[1]).not.toContain('disabled=""');
  expect(html).toContain("撤回事件会记入触发记录");
});

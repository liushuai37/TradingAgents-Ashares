"""Frozen Turtle states, historical replay, and changes between actually acquired daily publications."""
from bisect import bisect_right
from copy import deepcopy
from dataclasses import dataclass
from datetime import timezone
from itertools import groupby

from .archives import snapshot_files
from .contract import Capabilities, state_identity
from .daily_archive import DailyInputs, market_day, publications
from .turtle_rules import KINDS, PRESETS, RULE, digest, parameters, timeline

ID = "turtle"
OPERATIONS = ("getSnapshot", "getEvents", "replay")


def _identity(stock,start,version,variant):
    return state_identity(framework=ID,symbol=stock,sampling="1d",t0=start,parameters=parameters(variant),
                          rule_version=RULE,data_version=version)


@dataclass(frozen=True)
class Publication:
    inputs: DailyInputs
    variant: str
    state_id: str
    run_id: str

    def events(self, day):
        row = timeline(self.inputs,self.variant).get(day)
        return {e["kind"]:e for e in row["events"]} if row else {}

    def fields(self, day):
        m = self.inputs.meta
        return {"frameworkId":ID,"stateId":self.state_id,"runId":self.run_id,"symbol":m["symbol"],"variant":self.variant,
                "t0":m["requested_start"],"actualStart":self.inputs.days[0],"asOf":day,"samplingPeriod":"1d",
                "parameters":parameters(self.variant),"ruleVersion":RULE,"dataVersion":m["data_version"],
                "sourceRetrievedAt":m["snapshot_created_at"],"source":m["source"],
                "viewerUrl":f"/api/research/frameworks/{ID}/states/{self.state_id}?asOf={day}&projection=full"}

    def snapshot(self, day, *, previous=False):
        days = self.inputs.days
        pos = bisect_right(days,day)-1
        if pos < 0 or (not previous and days[pos] != day):
            raise KeyError("该日没有已归档的海龟日线状态。")
        day = days[pos]
        by_day = timeline(self.inputs,self.variant)
        rows = deepcopy([by_day[d] for d in days[max(0,pos-59):pos+1]])
        return {**self.fields(day),"summary":rows[-1],"snapshot":{"rows":rows}}


def changes(before, after):
    result = []
    for kind in KINDS:
        old, new = before.get(kind), after.get(kind)
        if old != new:
            record = new or old
            result.append({"layer":kind, "objectId":record["id"], "confirmedAt":record["date"],
                           "operation":"withdrawn" if new is None else "confirmed" if old is None else "revised",
                           "before":dict(old) if old else None,"after":dict(new) if new else None})
    return result


class Turtle:
    def __init__(self, raw_inputs=snapshot_files):
        self._files = raw_inputs

    def get_capabilities(self):
        return Capabilities(ID,"海龟交易","按归档日线收盘确认突破、半个 ATR 加仓和退出，逐日保留假设仓位。",
                            ID,("1d",),OPERATIONS,("turtle-trading",),("query_framework_state","query_framework_events"))

    def _items(self,symbol=None,wanted=None,variant=None):
        variants = (variant,) if variant else PRESETS
        accept = (lambda s,t,v:any(_identity(s,t,v,k)==wanted for k in variants)) if wanted else None
        for inp in publications(self._files,symbol,accept):
            m = inp.meta
            for k in variants:
                state = _identity(m["symbol"],m["requested_start"],m["data_version"],k)
                if not wanted or wanted == state:
                    stamp = inp.acquired.astimezone(timezone.utc).isoformat(timespec="microseconds")
                    yield Publication(inp,k,state,digest((state,stamp)))

    def _resolve(self,sid):
        item = min(self._items(wanted=sid),key=lambda r:r.inputs.acquired,default=None)
        if item is None:
            raise KeyError("找不到此版本的海龟日线观察。")
        return item

    def source(self,state_id):
        return self._resolve(state_id).inputs.meta["source"]

    def _lineage(self, first, through):
        m = first.inputs.meta
        ordered = sorted((p for p in self._items(m["symbol"],variant=first.variant)
                          if p.inputs.meta["source"] == m["source"] and p.inputs.meta["requested_start"] == m["requested_start"]
                          and first.inputs.acquired <= p.inputs.acquired <= through),
                         key=lambda p:p.inputs.acquired)
        end = m["requested_end"]
        for _, group in groupby(ordered, key=lambda p:p.inputs.acquired):
            versions = {p.run_id:p for p in group if p.inputs.meta["requested_end"] >= end}
            if not versions:
                continue
            if len(versions) > 1:
                raise ValueError("同一取得时刻存在冲突的日线归档，无法判定订正顺序。")
            current, = versions.values()
            end = current.inputs.meta["requested_end"]
            yield current

    def states(self,symbol=None):
        states = {}
        for p in sorted(self._items(symbol), key=lambda s:s.inputs.acquired):
            states.setdefault(p.state_id,{**p.fields(p.inputs.days[-1]),"firstObservation":p.inputs.days[0],
                               "lastObservation":p.inputs.days[-1],"operations":list(OPERATIONS)})
        return {"states":sorted(states.values(),key=lambda s:(s["symbol"],s["variant"],s["sourceRetrievedAt"],s["stateId"]))}

    def get_snapshot(self,state_id,as_of=None):
        item = self._resolve(state_id)
        return item.snapshot(market_day(as_of) if as_of is not None else item.inputs.days[-1])

    def observe_at_or_before(self,state_id,cutoff):
        return self._resolve(state_id).snapshot(market_day(cutoff),previous=True)

    def replay(self,state_id,as_of):
        return self.get_snapshot(state_id,as_of)

    def get_events(self,state_id,as_of=None,*,after=None,limit=50):
        item = self._resolve(state_id)
        days = item.inputs.days
        day = market_day(as_of) if as_of is not None else days[-1]
        if not days[0] <= day <= days[-1] or (after is not None and market_day(after)>day) or not 1<=limit<=100:
            raise ValueError("事件查询区间或条数无效。")
        m = item.inputs.meta
        older = [p for p in self._items(m["symbol"],variant=item.variant) if p.inputs.meta["source"] == m["source"]
                 and p.inputs.meta["requested_start"] == m["requested_start"] and p.inputs.meta["requested_end"] <= m["requested_end"]
                 and p.inputs.acquired < item.inputs.acquired]
        nearest = max((p.inputs.acquired for p in older), default=None)
        prior = {p.run_id:p for p in older if p.inputs.acquired == nearest}
        if len(prior) > 1:
            raise ValueError("同一取得时刻有冲突的先前版本，不能判定事件订正。")
        parent = next(iter(prior.values()),None)
        matching = []
        candidates = tuple(sorted(set(days) | set(parent.inputs.days))) if parent else days
        for d in candidates[bisect_right(candidates,after or ""):bisect_right(candidates,day)]:
            current = item.events(d)
            transitions = {c["layer"]:c for c in changes({},current)}
            if parent:
                transitions.update((c["layer"],c) for c in changes(parent.events(d),current))
            if transitions:
                matching.append({"day":d,"type":"changes","changes":list(transitions.values())})
                if len(matching)>limit:
                    break
        return {"stateId":state_id,"asOf":day,"events":matching[:limit],
                "nextAfter":matching[limit-1]["day"] if len(matching)>limit else None}

    def publications_on(self,state_id,day,start,end):
        first = self._resolve(state_id)
        previous = None
        for item in self._lineage(first,end):
            acquired = item.inputs.acquired
            if acquired > start and item.inputs.meta["requested_start"] <= day <= item.inputs.meta["requested_end"]:
                old = previous.events(day) if previous else {}
                for change in changes(old,item.events(day)):
                    yield item, change
            if acquired > start and previous:
                # Late corrections to earlier, already published signals are auditable withdrawals, never fresh entries.
                for d in previous.inputs.days:
                    if d >= day:
                        break
                    old = previous.events(d)
                    if old:
                        for c in changes(old,item.events(d)):
                            if c["operation"] == "withdrawn":
                                yield item,c
            previous = item

    def known_observation(self,state_id,day,known,pin=None):
        first = self._resolve(state_id)
        current = None
        for item in self._lineage(first,known):
            if not pin or (item.state_id == pin.get("stateId") and item.run_id == pin.get("runId") and
                           item.inputs.meta["data_version"] == pin.get("dataVersion") and pin.get("archiveDay") == day):
                current = item
        if current is None:
            raise KeyError("在该时点没有可验证的海龟日线版本。")
        # A correction to an exchange calendar can remove this day; expose the last known observation with its own date.
        return current.snapshot(market_day(day),previous=True)

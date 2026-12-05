"""Translate retained framework evidence into confirmed, replayable research triggers."""
import hashlib
from datetime import date, datetime, time, timedelta, timezone

from market_research import minute_structure
from market_research.frameworks import registry
from market_research.frameworks.dragon import KINDS as DRAGON_KINDS
from market_research.frameworks.sector_rotation import KINDS as SECTOR_KINDS
from market_research.frameworks.turtle_rules import KINDS as TURTLE_KINDS
from .framework_instances import canonical
from .market_collection import SHANGHAI
from .minute_frameworks import location

KINDS = ("fractals", "strokes", "segments", "centers", "moves", "strokeCenters", "strokeMoves")


def _instant(value):
    instant = datetime.fromisoformat(value) if isinstance(value, str) else value
    if not isinstance(instant, datetime) or instant.utcoffset() is None:
        raise ValueError("知识时点需要明确时区")
    return instant.astimezone(timezone.utc)


def _stamp(value):
    return _instant(value).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _close(day):
    return datetime.combine(day, time(15), SHANGHAI)


def _daily_source(instance):
    framework = registry.get(instance["frameworkId"])
    info = framework.signal_publication(instance["stateId"])
    if info["symbol"] != instance["symbol"] or info["dataVersion"] != instance["dataVersion"]:
        raise KeyError("日线实验与框架实例不匹配")
    if not info["snapshotCreatedAt"]:
        raise KeyError("日线来源没有已记录的原始行情取得时间")
    return framework, info, _instant(info["snapshotCreatedAt"])


def _event(instance, day, change, known, confirmed, source_ref):
    kind, obj, operation = change["layer"], change["objectId"], change["operation"]
    if not obj or confirmed > known:
        raise ValueError("框架事件的确认时间或对象标识与原始记录不一致")
    # Sequence numbers locate a local row. Source versions and object identity survive
    # a complete replay into a database whose other symbols have different row IDs.
    identity = {k: v for k, v in source_ref.items() if k != "eventSeq"}
    identity.update(instanceId=instance["instanceId"], kind=kind, operation=operation)
    historical = known.astimezone(SHANGHAI).date() > day
    return {"symbol": instance["symbol"], "instanceId": instance["instanceId"], "tradeDate": day.isoformat(),
            "kind": kind, "operation": operation, "eventId": hashlib.sha256(canonical(identity)).hexdigest(),
            "confirmedAt": _stamp(confirmed), "knownAt": _stamp(known), "sourceRef": source_ref,
            "historicalReplay": historical, "triggerEligible": not historical,
            "before": change["before"], "after": change["after"]}


def scan(store, instance, day, after, through):
    """Return (after, through] on one trading day's source, including explicit invalidations.

    An unset lower bound initializes the watch without dispatching earlier observations.
    Kinds and research scope are filtered independently by the consuming trigger rule.
    """
    end = _instant(through)
    if after is None:
        return []
    start = _instant(after)
    if start > end:
        raise ValueError("扫描开始时间晚于结束时间")
    if start == end or day > end.astimezone(SHANGHAI).date():
        return []
    if (instance["frameworkId"], instance["samplingPeriod"]) in (("dragon-tiger", "disclosure"), ("sector-rotation", "1d")):
        if instance["frameworkId"] == "sector-rotation":
            from .sector_rotation import publications_on
        else:
            from .dragon_disclosures import publications_on
        result = []
        for known, change, ref in publications_on(store, instance, day, start, end):
            trade_day = date.fromisoformat(change["confirmedAt"])
            # The provider gives a trade date. Confirmation is the first system observation of this version.
            result.append(_event(instance, trade_day, change, _instant(known), _instant(known), ref))
        return result
    if instance["frameworkId"] == "turtle" and instance["samplingPeriod"] == "1d":
        result = []
        framework = registry.get("turtle")
        for pub,change in framework.publications_on(instance["stateId"],day.isoformat(),start,end):
            trade_day = date.fromisoformat(change["confirmedAt"])
            ref = {"frameworkId":"turtle","runId":pub.run_id,"stateId":pub.state_id,"dataVersion":pub.inputs.meta["data_version"],
                   "ruleVersion":instance["ruleVersion"],"archiveDay":trade_day.isoformat(),"objectId":change["objectId"]}
            result.append(_event(instance,trade_day,change,pub.inputs.acquired,_close(trade_day),ref))
        return result
    if instance["frameworkId"] != "chanlun":
        raise ValueError("此框架尚无已注册的确认事件源")
    result = []
    if instance["samplingPeriod"] == "1d":
        framework, info, acquired = _daily_source(instance)
        known = max(_close(day), acquired)
        if start < known <= end:
            for change in framework.confirmed_changes(instance["stateId"], day.isoformat(), info["runId"]):
                confirmed = _close(date.fromisoformat(change["confirmedAt"]))
                ref = {k: info[k] for k in ("runId", "stateId", "dataVersion", "ruleVersion")}
                ref.update(archiveDay=day.isoformat(), objectId=change["objectId"])
                result.append(_event(instance, day, change, known, confirmed, ref))
    elif instance["samplingPeriod"] == "1m":
        path, service = location(store)
        try:
            changes = minute_structure.confirmed_changes(path, service, instance["symbol"], day.isoformat(),
                                                        after=start.isoformat(), through=end.isoformat())
        except minute_structure.NoMinuteStream:
            return []
        for change in changes:
            ref = {k: change[k] for k in ("stateId", "dataVersion", "generation", "objectId", "eventSeq")}
            result.append(_event(instance, day, change, _instant(change["knownAt"]), _instant(change["confirmedAt"]), ref))
    else:
        raise ValueError("框架实例采样周期不支持事件读取")
    return result


def observation_at(store, instance, day, through, *, source_ref=None):
    """Read selected research evidence as known at trigger time, optionally pinning its originating version."""
    end = _instant(through)
    pin = source_ref or {}
    if day > end.astimezone(SHANGHAI).date():
        raise KeyError("截止时点尚未到达研究日")
    if instance["frameworkId"] == "sector-rotation" and instance["samplingPeriod"] == "1d":
        from .sector_rotation import observation_at as sector_at
        return sector_at(store, instance, day, end, source_ref=source_ref)
    if instance["frameworkId"] == "dragon-tiger" and instance["samplingPeriod"] == "disclosure":
        from .dragon_disclosures import observation_at as disclosure_at
        return disclosure_at(store, instance, day, end, source_ref=source_ref)
    if instance["frameworkId"] == "turtle" and instance["samplingPeriod"] == "1d":
        cutoff = day if end >= _close(day) else day - timedelta(days=1)
        value = registry.get("turtle").known_observation(instance["stateId"],cutoff.isoformat(),end,pin)
        if value["symbol"] != instance["symbol"]:
            raise KeyError("指定版本与股票不相符。")
        return {**value,"availableAt":_stamp(max(_instant(value["sourceRetrievedAt"]),_close(date.fromisoformat(value["asOf"]))))}
    if instance["frameworkId"] == "price-evidence" and instance["samplingPeriod"] == "1d":
        if pin:
            raise KeyError("该旁证框架没有触发事件版本。")
        cutoff = day if end >= _close(day) else day - timedelta(days=1)
        state = registry.get("price-evidence").observe_at_or_before(instance["stateId"], cutoff.isoformat())
        acquired = _instant(state["sourceRetrievedAt"])
        if (state["symbol"] != instance["symbol"] or state["dataVersion"] != instance["dataVersion"]
                or acquired > end):
            raise KeyError("截至触发时点，此股票对应版本的日线归档尚不可用。")
        return {**state, "availableAt": _stamp(max(acquired, _close(date.fromisoformat(state["asOf"]))))}
    if instance["frameworkId"] != "chanlun":
        raise KeyError("框架缺少已注册的知识时点观察")
    if instance["samplingPeriod"] == "1d":
        framework, info, acquired = _daily_source(instance)
        if acquired > end:
            raise KeyError("截至该时点尚未取得原始日线快照")
        if pin:
            if (pin.get("runId"), pin.get("stateId"), pin.get("dataVersion"), pin.get("archiveDay")) != (
                    info["runId"], info["stateId"], info["dataVersion"], day.isoformat()) or end < _close(day):
                raise KeyError("触发事件与日线归档观察不匹配")
            value = framework.replay(instance["stateId"], day.isoformat())
        else:
            cutoff = day if end >= _close(day) else day - timedelta(days=1)
            value = framework.observe_at_or_before(instance["stateId"], cutoff.isoformat())
        if value["runId"] != info["runId"]:
            raise KeyError("日线回放档案版本已变更")
        return {**value, "availableAt": _stamp(max(acquired, _close(date.fromisoformat(value["asOf"]))))}
    if instance["samplingPeriod"] != "1m":
        raise KeyError("未注册的采样周期")
    path, service = location(store)
    if pin and not all(pin.get(k) for k in ("generation", "stateId", "dataVersion")):
        raise KeyError("分钟触发事件缺少原始版本")
    value = minute_structure.read_state(path, service, instance["symbol"], day.isoformat(),
        known_at=end.isoformat(), generation=pin.get("generation"), data_version=pin.get("dataVersion"), projected_only=True)
    if pin and pin["stateId"] != value["stateId"]:
        raise KeyError("分钟触发事件与观察不匹配")
    if value["status"] != "observed" and not (pin and value["status"] == "empty"):
        raise KeyError("该知识时点没有可用的分钟结构观察")
    counts = value["counts"]
    return {**value, "asOf": day.isoformat(), "frameworkId": "chanlun",
            "summary": {"counts": {**counts, "bars": value["barCount"]},
                        "strokeStructureCounts": {"centers": counts["strokeCenters"], "moves": counts["strokeMoves"]}}}

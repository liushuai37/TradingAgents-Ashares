"""Chanlun adapter for immutable published daily experiments and their recorded prefixes."""

import hashlib
import json
import logging
import sqlite3
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import date
from urllib.parse import urlencode

from ..experiment import LAYERS
from ..geometry import RULE_VERSION as GEOMETRY_VERSION
from ..morphology import RULE_VERSION as MORPHOLOGY_VERSION
from ..morphology import STROKE_STRUCTURE_VERSION
from ..viewer import observation
from .archives import Archive, archived_runs, connect
from .chanlun_audit import PRICE_BASIS, audit_objects, audit_snapshot
from .contract import Capabilities, state_identity, structure_evidence

log = logging.getLogger(__name__)


def _date(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("日期需使用 YYYY-MM-DD")
    return value


def _confirmed_change(layer, obj, before, after):
    old = before if before and before.get("status") == "confirmed" else None
    new = after if after and after.get("status") == "confirmed" else None
    if old == new:
        return None
    operative = new or old
    return {"layer": layer, "objectId": obj,
            "operation": "withdrawn" if not new else "revised" if old else "confirmed",
            "confirmedAt": operative["confirmed_at"], "before": structure_evidence(old), "after": structure_evidence(after)}


@dataclass(frozen=True)
class PublishedState:
    state_id: str
    archive: Archive
    variant: str
    t0: str
    start: str
    sampling: str
    parameters: dict
    first_observation: str | None
    last_observation: str | None
    observation_count: int
    has_final: bool

    def fields(self, day=None):
        entry = self.archive.entry
        params = {"variant": self.variant}
        if day is not None:
            params["day"] = day
        return {
            "stateId": self.state_id, "frameworkId": "chanlun", "runId": entry["runId"],
            "symbol": entry["symbol"], "variant": self.variant, "t0": self.t0,
            "actualStart": self.start, "asOf": day or entry["asOf"],
            "samplingPeriod": self.sampling, "parameters": self.parameters,
            "dataVersion": entry["snapshotId"], "ruleVersion": entry["ruleVersion"],
            "morphologyVersion": entry["morphologyVersion"],
            "viewerUrl": entry["viewerUrl"] + "?" + urlencode(params),
        }

    def descriptor(self):
        operations = ["getSnapshot"]
        if (self.archive.entry["ruleVersion"] == GEOMETRY_VERSION
                and self.archive.entry["morphologyVersion"] == MORPHOLOGY_VERSION
                and self.parameters.get("adjustment") == PRICE_BASIS):
            operations.append("audit")
        if self.first_observation:
            operations.extend(("getEvents", "replay"))
        return {**self.fields(), "operations": operations,
                "firstObservation": self.first_observation, "lastObservation": self.last_observation}


def _state_series(archive):
    entry, report = archive.entry, archive.manifest
    sampling = report.get("sampling", report["data"].get("sampling_period", "1d"))
    if sampling != "1d":  # The format-1 observer and its price basis are defined for daily bars.
        return
    with closing(connect(archive.path)) as db:
        variants = {row[0] for row in db.execute("SELECT name FROM variants")}
        first, last, count = db.execute("SELECT min(day),max(day),count(*) FROM replay").fetchone()
    for variant, facts in report["experiments"].items():
        if variant not in ("A", "B", "C", "D", "E") or not facts.get("actual_start"):
            continue
        has_replay = variant == "A" and count > 0
        if variant not in variants and not (has_replay and last == entry["lastBar"]):
            continue
        start = _date(facts["actual_start"])
        t0 = _date(facts.get("requested_start", start))
        parameters = {
            "adjustment": report["data"].get("adjustment"),
            "morphologyVersion": entry["morphologyVersion"],
            "implementationHashes": report.get("source_sha256", {}),
        }
        if entry["ruleVersion"].startswith("chan-l0-strict/"):
            parameters["strokeStructureVersion"] = STROKE_STRUCTURE_VERSION
        key = state_identity(framework="chanlun", symbol=entry["symbol"], sampling=sampling, t0=t0,
                             parameters=parameters, rule_version=entry["ruleVersion"],
                             data_version=entry["snapshotId"])
        yield PublishedState(key, archive, variant, t0, start, sampling, parameters,
                             first if has_replay else None, last if has_replay else None,
                             count if has_replay else 0, variant in variants)


@contextmanager
def _open_state(state):
    # Discovery and reading are separate. A republished file must never answer for the old run.
    with closing(connect(state.archive.path)) as db:
        db.execute("BEGIN")
        row = db.execute("SELECT json FROM manifest LIMIT 1").fetchone()
        if row is None or hashlib.sha256(row[0].encode()).hexdigest() != state.archive.entry["runId"]:
            raise KeyError("实验版本已变更，请重新选择研究状态")
        yield db


class FrozenChanlun:
    def __init__(self, source=archived_runs):
        self._source = source

    def get_capabilities(self):
        return Capabilities(
            "chanlun", "缠论", "按 T0 查看已发布的日线结构快照，A 组可逐日回放。",
            "chanlun", ("1d",), ("getSnapshot", "getEvents", "replay", "audit"),
            ("chan-theory",), ("query_framework_state", "query_framework_events", "query_framework_audit"),
        )

    def _states(self, symbol=None):
        states = {}
        for archive in self._source(symbol):
            try:
                for state in _state_series(archive):
                    previous = states.get(state.state_id)
                    # Reprofiling the same inputs can produce another runId. Prefer the archive
                    # with the longest persisted replay, and break ties independently of directory order.
                    if previous is None or (state.observation_count, state.archive.entry["runId"]) > (
                            previous.observation_count, previous.archive.entry["runId"]):
                        states[state.state_id] = state
            except (sqlite3.Error, ValueError, KeyError, TypeError) as exc:
                log.warning("无法读取框架状态 %s (%s)", archive.path.name, type(exc).__name__)
        return states

    def states(self, symbol=None):
        states = self._states(symbol)
        return {"states": [item.descriptor() for item in sorted(states.values(), key=lambda s: (
            s.archive.entry["symbol"], s.t0, s.state_id))]}

    def _resolve(self, state_id):
        state = self._states().get(state_id)
        if state is None:
            raise KeyError("未找到该版本的研究状态")
        return state

    @staticmethod
    def _snapshot(state, day):
        with _open_state(state) as db:
            snapshot = observation(db, state.variant, day)
        summary = {"counts": {"bars": len(snapshot["bars"]),
                              **{name: len(snapshot[name]) for name in LAYERS if name in snapshot}}}
        def statuses(items):
            return dict(Counter(row["status"] for row in items if row.get("status")))
        summary["statuses"] = {k: statuses(snapshot[k]) for k in ("strokes", "segments", "centers", "moves")
                               if k in snapshot}
        if "stroke_structure" in snapshot:
            structure = snapshot["stroke_structure"]
            summary["strokeStructureCounts"] = {name: len(structure[name]) for name in ("centers", "moves")}
            summary["statuses"].update({f"stroke{k.title()}": statuses(structure[k]) for k in ("centers", "moves")})
        return {**state.fields(day), "summary": summary, "snapshot": snapshot}

    def get_snapshot(self, state_id, as_of=None):
        state = self._resolve(state_id)
        if as_of is not None:
            _date(as_of)
        if as_of is None or as_of == state.archive.entry["asOf"]:
            if state.has_final:
                return self._snapshot(state, None)
            as_of = state.last_observation
        if not state.first_observation or not state.first_observation <= as_of <= state.last_observation:
            raise KeyError("此观察日无已发布的快照")
        return self._snapshot(state, as_of)

    def audit(self, state_id, as_of=None, **query):
        return audit_snapshot(self.get_snapshot(state_id, as_of), **query)

    def audit_objects(self, state_id, as_of, layer, **query):
        return audit_objects(self.get_snapshot(state_id, as_of), layer, **query)

    def replay(self, state_id, as_of):
        state = self._resolve(state_id)
        day = _date(as_of)
        if not state.first_observation or not state.first_observation <= day <= state.last_observation:
            raise KeyError("此实验组未记录该观察日的回放")
        return self._snapshot(state, day)

    def signal_publication(self, state_id):
        state = self._resolve(state_id)
        return {**state.fields(), "snapshotCreatedAt": state.archive.manifest["data"].get("snapshot_created_at")}

    def confirmed_changes(self, state_id, day, run_id):
        """Read one archived daily delta; an initial load never signals a new confirmation."""
        state = self._resolve(state_id)
        if state.archive.entry["runId"] != run_id:
            raise KeyError("日线回放档案版本已变更")
        if not state.first_observation or day <= state.first_observation or day > state.last_observation:
            return []
        with _open_state(state) as db:
            row = db.execute("SELECT delta,meta FROM replay WHERE day=?", (_date(day),)).fetchone()
            if row is None:
                return []
            delta = json.loads(row[0])
            layers = ("fractals", "strokes", "segments", "centers", "moves")
            prior = {}
            strokes = delta.get("strokes", {})
            previous_day, previous_meta = db.execute(
                "SELECT day,meta FROM replay WHERE day<? ORDER BY day DESC LIMIT 1", (day,)).fetchone()
            changed_chain = json.loads(row[1]).get("active_chain_start") != json.loads(previous_meta).get("active_chain_start")
            project_strokes = (state.archive.entry["ruleVersion"].startswith("chan-l0-strict/") and
                               (changed_chain or strokes.get("put") or strokes.get("remove")))
            if project_strokes or any(delta.get(k, {}).get("changed_confirmed") for k in layers):
                prior = observation(db, state.variant, previous_day)
            changes = []
            for layer in layers:
                detail = delta.get(layer, {})
                old = {r["id"]: r for r in prior.get(layer, []) if r.get("status") == "confirmed"}
                updated = {r["id"]: r for r in detail.get("put", [])}
                for obj in sorted(set(updated) | set(detail.get("remove", []))):
                    change = _confirmed_change(layer, obj, old.get(obj), updated.get(obj))
                    if change:
                        changes.append(change)
            if project_strokes:
                current = observation(db, state.variant, day)["stroke_structure"]
                for name in ("centers", "moves"):
                    old = {r["id"]: r for r in prior["stroke_structure"][name]}
                    new = {r["id"]: r for r in current[name]}
                    for obj in sorted(old.keys() | new.keys()):
                        change = _confirmed_change("stroke" + name.title(), obj, old.get(obj), new.get(obj))
                        if change:
                            changes.append(change)
            return changes

    def observe_at_or_before(self, state_id, cutoff):
        state = self._resolve(state_id)
        cutoff = _date(cutoff)
        if state.has_final and state.archive.entry["asOf"] <= cutoff:
            return self._snapshot(state, None)
        if state.first_observation:
            with _open_state(state) as db:
                day = db.execute("SELECT max(day) FROM replay WHERE day<=?", (cutoff,)).fetchone()[0]
            if day:
                return self._snapshot(state, day)
        raise KeyError("此实例在研究截止日之前没有已发布观察")

    def get_events(self, state_id, as_of=None, *, after=None, limit=50):
        state = self._resolve(state_id)
        if not state.first_observation:
            raise KeyError("此实验组未发布逐日事件")
        until = state.archive.entry["asOf"] if as_of is None else _date(as_of)
        if not state.first_observation <= until <= state.archive.entry["asOf"]:
            raise KeyError("此日期超出已记录的事件范围")
        if after is not None and _date(after) > until:
            raise ValueError("分页起点不得晚于观察日")
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("每页可读取 1 至 100 个观察日")
        events = []
        with _open_state(state) as db:
            rows = db.execute("SELECT day,delta FROM replay WHERE day>? AND day<=? ORDER BY day LIMIT ?",
                              (after or "", until, limit + 1))
            for day, raw in rows:
                if len(events) == limit:
                    return {"stateId": state_id, "asOf": until, "events": events, "nextAfter": events[-1]["day"]}
                layers = {
                    name: {"put": len(change["put"]), "remove": len(change["remove"]),
                           "changedConfirmed": len(change["changed_confirmed"]),
                           "stableConfirmed": change["stable_confirmed"]}
                    for name, change in json.loads(raw).items()
                }
                events.append({"day": day, "type": "baseline" if day == state.first_observation else "changes",
                               "layers": layers, "viewerUrl": state.fields(day)["viewerUrl"]})
        return {"stateId": state_id, "asOf": until, "events": events, "nextAfter": None}

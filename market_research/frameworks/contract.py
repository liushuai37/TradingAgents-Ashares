"""Versioned identities and capabilities at the deterministic research boundary."""

import hashlib
import json
from dataclasses import dataclass
from typing import Protocol


def structure_evidence(row):
    """Bound a structural change to the observed object's identity, endpoints, prices and status."""
    if row is None:
        return None
    fields = ("id", "kind", "level", "direction", "status", "lifecycle", "start", "end",
              "confirmed_at", "first_seen_at", "updated_at", "start_price", "end_price", "price",
              "low", "high", "zd", "zg", "dd", "gg")
    return {k: row[k] for k in fields if k in row and isinstance(row[k], (str, int, float, type(None)))}


def state_identity(*, framework: str, symbol: str, sampling: str, t0: str,
                   parameters: dict, rule_version: str, data_version: str) -> str:
    """The same calculation can be shared by multiple runs and consumers."""
    material = {
        "format": 1, "framework": framework, "symbol": symbol, "sampling": sampling, "t0": t0,
        "parameters": parameters, "ruleVersion": rule_version, "dataVersion": data_version,
    }
    encoded = json.dumps(material, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True)
class Capabilities:
    id: str
    name: str
    description: str
    view_id: str
    sampling_periods: tuple[str, ...]
    operations: tuple[str, ...]
    skills: tuple[str, ...]
    tools: tuple[str, ...]

    def public(self) -> dict:
        return {
            "id": self.id, "name": self.name, "description": self.description, "viewId": self.view_id,
            "samplingPeriods": list(self.sampling_periods), "operations": list(self.operations),
            "skills": list(self.skills), "tools": list(self.tools),
        }


class ResearchFramework(Protocol):
    def get_capabilities(self) -> Capabilities: ...
    def states(self, symbol: str | None = None) -> dict: ...
    def get_snapshot(self, state_id: str, as_of: str | None = None) -> dict: ...
    def get_events(self, state_id: str, as_of: str | None = None, *,
                   after: str | None = None, limit: int = 50) -> dict: ...


class ReplayFramework(ResearchFramework, Protocol):
    def replay(self, state_id: str, as_of: str) -> dict: ...


class IncrementalFramework(ResearchFramework, Protocol):
    """Opt-in write-side contract. Implementations publish snapshots after validated inputs."""
    def initialize(self, *, symbol: str, sampling: str, t0: str, parameters: dict,
                   rule_version: str, data_version: str) -> str: ...
    def update(self, state_id: str, *, data_version: str, changes: list[dict]) -> str: ...


class FrameworkRegistry:
    def __init__(self, frameworks):
        self._frameworks: dict[str, ResearchFramework] = {}
        for framework in frameworks:
            key = framework.get_capabilities().id
            if key in self._frameworks:
                raise ValueError(f"Duplicate research framework {key}")
            self._frameworks[key] = framework

    def catalog(self):
        return {"frameworks": [item.get_capabilities().public() for item in self._frameworks.values()]}

    def get(self, framework_id: str) -> ResearchFramework:
        try:
            return self._frameworks[framework_id]
        except KeyError:
            raise KeyError("未注册该研究框架") from None

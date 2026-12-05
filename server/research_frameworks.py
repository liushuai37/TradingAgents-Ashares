"""Read-only application endpoints for registered research frameworks and pinned states."""
from collections.abc import Callable
from datetime import date
from typing import Annotated, Literal, TypeVar

from fastapi import APIRouter, HTTPException, Path, Query, Request
from pydantic import AwareDatetime

from market_research.frameworks import registry
from .chanlun.engine import RULE_VERSION as LIBRARY_RULE
from .market_experiments import SYMBOL

router = APIRouter(prefix="/api/research/frameworks")
FrameworkId = Annotated[str, Path(pattern=r"^[a-z][a-z0-9-]{0,63}$")]
StateId = Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")]
StockFilter = Annotated[str | None, Query(pattern=SYMBOL)]
PageSize = Annotated[int, Query(ge=1, le=100)]
Result = TypeVar("Result")


def _read(operation: Callable[..., Result], *args, **kwargs) -> Result:
    try:
        return operation(*args, **kwargs)
    except KeyError as exc:
        raise HTTPException(404, str(exc.args[0])) from exc
    except (ValueError, NotImplementedError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("")
def frameworks():
    return registry.catalog()


def _archive_read(request, framework_id, operation, *args, **kwargs):
    framework = _read(registry.get, framework_id)
    read = getattr(framework, operation)
    if framework_id in {"dragon-tiger", "sector-rotation"}:
        with request.app.state.store.db.connect() as conn:
            return _read(read, conn, *args, **kwargs)
    if kwargs.pop("known_at", None) is not None:
        raise HTTPException(422, "该框架的冻结归档未提供按资料取得时刻检索的能力。")
    return _read(read, *args, **kwargs)


@router.get("/{framework_id}/states")
def states(framework_id: FrameworkId, symbol: StockFilter = None, request: Request = None, knownAt: AwareDatetime | None = None):
    return _archive_read(request, framework_id, "states", symbol, known_at=knownAt)


@router.get("/{framework_id}/states/{state_id}")
def state(framework_id: FrameworkId, state_id: StateId, asOf: date,
          projection: Literal["summary", "full"] = "summary", request: Request = None, knownAt: AwareDatetime | None = None):
    record = _archive_read(request, framework_id, "get_snapshot", state_id, asOf.isoformat(), known_at=knownAt)
    if projection == "full":
        return record
    # Keep agent evidence bounded; the full immutable observation remains available at this same address.
    return {name: value for name, value in record.items() if name != "snapshot"}


@router.get("/{framework_id}/states/{state_id}/events")
def state_events(framework_id: FrameworkId, state_id: StateId, asOf: date,
                 after: date | None = None, limit: PageSize = 25, request: Request = None, knownAt: AwareDatetime | None = None):
    return _archive_read(request, framework_id, "get_events", state_id, asOf.isoformat(),
                 after=after.isoformat() if after else None, limit=limit, known_at=knownAt)


@router.get("/{framework_id}/states/{state_id}/replay")
def state_replay(framework_id: FrameworkId, state_id: StateId, asOf: date, request: Request = None, knownAt: AwareDatetime | None = None):
    framework = _read(registry.get, framework_id)
    if "replay" not in framework.get_capabilities().operations:
        raise HTTPException(422, "该框架没有已注册的逐日回放。")
    return _archive_read(request, framework_id, "replay", state_id, asOf.isoformat(), known_at=knownAt)


@router.get("/chanlun/states/{state_id}/audit")
def compare_rules(state_id: StateId, asOf: date, limit: int = Query(3, ge=1, le=10),
                  libraryVersion: str = LIBRARY_RULE):
    return _read(registry.get("chanlun").audit, state_id, asOf.isoformat(),
                 sample_limit=limit, library_version=libraryVersion)


@router.get("/chanlun/states/{state_id}/audit/objects")
def compare_objects(state_id: StateId, asOf: date, layer: str,
                    kind: Literal["equal", "changed", "strictOnly", "libraryOnly"] | None = None,
                    start: Annotated[date | None, Query(alias="from")] = None,
                    to: date | None = None, offset: int = Query(0, ge=0), limit: PageSize = 20,
                    libraryVersion: str = LIBRARY_RULE):
    return _read(registry.get("chanlun").audit_objects, state_id, asOf.isoformat(), layer,
                 kind=kind, start=start.isoformat() if start else None, end=to.isoformat() if to else None,
                 offset=offset, limit=limit, library_version=libraryVersion)

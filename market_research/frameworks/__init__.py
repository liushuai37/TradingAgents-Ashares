"""Code-registered deterministic research frameworks available to the V2 application."""

from .archives import archived_runs
from .chanlun import FrozenChanlun
from .contract import FrameworkRegistry


def build_registry(source=archived_runs):
    return FrameworkRegistry([FrozenChanlun(source)])


registry = build_registry()

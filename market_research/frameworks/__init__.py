"""Code-registered deterministic research frameworks available to the V2 application."""

from .archives import archived_runs, snapshot_files
from .chanlun import FrozenChanlun
from .contract import FrameworkRegistry
from .dragon import DragonTiger
from .price_evidence import PriceEvidence
from .sector_rotation import SectorRotation
from .turtle import Turtle


def build_registry(source=archived_runs, raw_inputs=snapshot_files):
    return FrameworkRegistry([FrozenChanlun(source), PriceEvidence(raw_inputs), Turtle(raw_inputs), DragonTiger(), SectorRotation()])


registry = build_registry()

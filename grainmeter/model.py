"""一次分粒运行的内存数据束（run bundle）。"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from .geom import Component
from .metrics import Calibration, RegionStat
from .seeds import Seed, SeedIssue


@dataclass
class RunBundle:
    gray: bytearray
    mask: bytearray
    w: int
    h: int
    cal: Calibration
    seeds: List[Seed]
    issues: List[SeedIssue]
    comp_of: List[int]
    components: List[Component]
    dist2: List[int]
    label_map: List[int]
    region_meta: Dict[int, Dict[str, Any]]
    stats: Dict[int, RegionStat]
    recon: Dict[str, int]
    warnings: List[Dict[str, Any]] = field(default_factory=list)
    notices: List[Dict[str, Any]] = field(default_factory=list)
    lineage: Optional[Dict[str, Any]] = None
    lineage_chain: List[Dict[str, Any]] = field(default_factory=list)
    params: Dict[str, Any] = field(default_factory=dict)
    hashes: Dict[str, str] = field(default_factory=dict)
    source_paths: Dict[str, str] = field(default_factory=dict)
    tool_version: str = "0.1.0"

    def pending_labels(self) -> set:
        return {lab for lab, m in self.region_meta.items() if m.get("status") == "pending"}

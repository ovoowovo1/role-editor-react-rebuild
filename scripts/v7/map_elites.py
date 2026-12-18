"""MAP-Elites diversity archive (edge coverage x max contiguous gap length) and Single-Best ablation archive."""
from __future__ import annotations

import random
from dataclasses import dataclass
from typing import Any

from selection import is_better_layout


@dataclass
class ArchiveEntry:
    decorations: list[dict[str, Any]]
    metrics: dict[str, Any]


class MapElitesArchive:
    """2D MAP-Elites grid binned by (edgeCoverage, maxGapLength). Discrete metrics for binning only."""

    def __init__(self, edge_bins: int = 8, gap_bins: int = 8, max_gap_ref: float = 20.0):
        self.edge_bins = edge_bins
        self.gap_bins = gap_bins
        self.max_gap_ref = max(1.0, max_gap_ref)
        self.cells: dict[tuple[int, int], ArchiveEntry] = {}
        self.best: ArchiveEntry | None = None

    def _bin(self, metrics: dict[str, Any]) -> tuple[int, int]:
        edge_cov = max(0.0, min(1.0, float(metrics.get("edgeCoverage", 0.0))))
        max_gap = max(0.0, float(metrics.get("maxGapLength", 0.0)))
        eb = min(self.edge_bins - 1, int(edge_cov * self.edge_bins))
        gb = min(self.gap_bins - 1, int(min(1.0, max_gap / self.max_gap_ref) * self.gap_bins))
        return (eb, gb)

    def add(self, decorations: list[dict[str, Any]], metrics: dict[str, Any]) -> bool:
        if not metrics.get("legal"):
            return False
        cell = self._bin(metrics)
        existing = self.cells.get(cell)
        updated = False
        if existing is None or is_better_layout(metrics, existing.metrics):
            self.cells[cell] = ArchiveEntry(decorations=[dict(d) for d in decorations], metrics=dict(metrics))
            updated = True
        if self.best is None or is_better_layout(metrics, self.best.metrics):
            self.best = ArchiveEntry(decorations=[dict(d) for d in decorations], metrics=dict(metrics))
            updated = True
        return updated

    def sample(self, rng: random.Random) -> ArchiveEntry | None:
        if not self.cells:
            return None
        if self.best is not None and rng.random() < 0.35:
            return self.best
        keys = list(self.cells.keys())
        return self.cells[keys[rng.randrange(len(keys))]]

    def stats(self) -> dict[str, Any]:
        return {
            "kind": "map_elites",
            "occupiedCells": len(self.cells),
            "totalCells": self.edge_bins * self.gap_bins,
        }


class SingleBestArchive:
    """Equal-budget ablation baseline: keeps only the top overall layouts without QD binning."""

    def __init__(self, capacity: int = 4):
        self.capacity = capacity
        self.items: list[ArchiveEntry] = []
        self.best: ArchiveEntry | None = None

    def add(self, decorations: list[dict[str, Any]], metrics: dict[str, Any]) -> bool:
        if not metrics.get("legal"):
            return False
        entry = ArchiveEntry(decorations=[dict(d) for d in decorations], metrics=dict(metrics))
        updated = False
        if self.best is None or is_better_layout(metrics, self.best.metrics):
            self.best = entry
            updated = True
        if len(self.items) < self.capacity:
            self.items.append(entry)
            return True
        # Replace worst if better than any stored
        worst_idx = 0
        for i in range(1, len(self.items)):
            if is_better_layout(self.items[worst_idx].metrics, self.items[i].metrics):
                worst_idx = i
        if is_better_layout(metrics, self.items[worst_idx].metrics):
            self.items[worst_idx] = entry
            updated = True
        return updated

    def sample(self, rng: random.Random) -> ArchiveEntry | None:
        if not self.items:
            return None
        return self.items[rng.randrange(len(self.items))]

    def stats(self) -> dict[str, Any]:
        return {"kind": "single_best", "stored": len(self.items)}

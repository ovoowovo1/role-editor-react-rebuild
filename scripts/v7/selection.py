"""Shared V7 best-layout selection rule, tie-averaged Spearman correlation, and Top-10 hit rate."""
from __future__ import annotations

from typing import Any, Sequence
import numpy as np
from scipy.stats import rankdata, spearmanr

COV_BAND = 0.005  # 0.5 percentage points (inclusive)


def _quality_tuple(item: dict[str, Any], max_cov: float) -> tuple[Any, ...]:
    """Lower tuple is BETTER.
    Within 0.5pp of max_cov (inclusive):
      lineLength asc -> exposedSamples asc -> visibleColorSamples asc -> -coveredRatio -> layers asc.
    Outside 0.5pp band:
      -coveredRatio -> lineLength asc -> exposedSamples asc -> visibleColorSamples asc -> layers asc.
    """
    cov = float(item["coveredRatio"])
    in_band = 0 if (max_cov - cov) <= (COV_BAND + 1e-12) else 1
    line_len = round(float(item.get("lineLength", 0.0)), 6)
    exposed = int(item.get("exposedSamples", 0))
    visible = int(item.get("visibleColorSamples", 0))
    layers = int(item.get("layers", 999))
    cov_key = -round(cov, 8)
    if in_band == 0:
        return (0, line_len, exposed, visible, cov_key, layers)
    return (1, cov_key, line_len, exposed, visible, layers)


def rank_legal_candidates(items: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Rank legal candidates according to the V7 best-layout selection rule.

    Returns:
      legal_indices: list of original indices that are legal
      ordered_indices: legal indices sorted best-first
      best_indices: set of legal indices tied for #1
      avg_ranks: dict[orig_idx -> float] average-tie rank (1 = best)
      all_tied: bool (True if < 2 legal items or all legal items share the same rank)
    """
    legal_indices = [i for i, item in enumerate(items) if item.get("legal")]
    if not legal_indices:
        return {
            "legal_indices": [],
            "ordered_indices": [],
            "best_indices": set(),
            "avg_ranks": {},
            "all_tied": True,
        }
    max_cov = max(float(items[i]["coveredRatio"]) for i in legal_indices)
    keys = {i: _quality_tuple(items[i], max_cov) for i in legal_indices}
    ordered = sorted(legal_indices, key=lambda i: (keys[i], i))
    best_key = keys[ordered[0]]
    best_indices = {i for i in legal_indices if keys[i] == best_key}

    # Map distinct sorted keys to integer ordinal levels, then average-tie rank via rankdata
    unique_keys = sorted(set(keys.values()))
    key_to_level = {k: idx for idx, k in enumerate(unique_keys)}
    levels = np.array([key_to_level[keys[i]] for i in legal_indices], dtype=np.float64)
    ranks = rankdata(levels, method="average")
    avg_ranks = {idx: float(r) for idx, r in zip(legal_indices, ranks)}
    all_tied = len(unique_keys) < 2
    return {
        "legal_indices": legal_indices,
        "ordered_indices": ordered,
        "best_indices": best_indices,
        "avg_ranks": avg_ranks,
        "all_tied": all_tied,
    }


def select_best_legal(items: Sequence[dict[str, Any]]) -> int | None:
    """Return the index of the best legal candidate, or None if none are legal."""
    info = rank_legal_candidates(items)
    return info["ordered_indices"][0] if info["ordered_indices"] else None


def is_better_layout(candidate: dict[str, Any], current: dict[str, Any] | None) -> bool:
    """Strict non-regressing comparison between two legal layouts (for archive/preview)."""
    if not candidate.get("legal"):
        return False
    if current is None:
        return True
    max_cov = max(float(candidate["coveredRatio"]), float(current["coveredRatio"]))
    return _quality_tuple(candidate, max_cov) < _quality_tuple(current, max_cov)


def compute_batch_metrics(
    gpu_items: Sequence[dict[str, Any]],
    editor_items: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    """Compare GPU scorer vs Editor validator on a single 100-candidate batch."""
    assert len(gpu_items) == len(editor_items)
    n = len(editor_items)

    # Coverage MAE (percentage points) over all candidates that were rasterized
    cov_diffs = [
        abs(float(g["coveredRatio"]) - float(e["coveredRatio"])) * 100.0
        for g, e in zip(gpu_items, editor_items)
    ]
    cov_mae_pp = float(np.mean(cov_diffs)) if cov_diffs else 0.0

    ed_rank = rank_legal_candidates(editor_items)
    gpu_rank = rank_legal_candidates(gpu_items)

    # Violation breakdown from editor
    violations: dict[str, int] = {}
    for e in editor_items:
        if not e.get("legal"):
            reason = str(e.get("failureReason") or "unknown")
            violations[reason] = violations.get(reason, 0) + 1

    zero_legal = len(ed_rank["legal_indices"]) == 0
    if zero_legal:
        return {
            "status": "zero_legal",
            "n": n,
            "legal_count": 0,
            "cov_mae_pp": cov_mae_pp,
            "spearman": None,
            "top10_hit": None,
            "top10_legal_rate": 0.0,
            "missed_best": None,
            "violations": violations,
        }

    # GPU top-10 selection (legal according to GPU first, then pad if <10)
    gpu_top10 = list(gpu_rank["ordered_indices"][:10])
    if len(gpu_top10) < 10:
        # Include any remaining candidates by GPU coveredRatio desc if GPU marked <10 legal
        rem = [i for i in range(n) if i not in gpu_top10]
        rem.sort(key=lambda i: (-float(gpu_items[i]["coveredRatio"]), i))
        gpu_top10.extend(rem[: 10 - len(gpu_top10)])

    top10_legal_count = sum(1 for i in gpu_top10 if editor_items[i].get("legal"))
    top10_legal_rate = top10_legal_count / max(1, len(gpu_top10))

    # Top-10 hit: any of editor's tied-#1 best legal layouts appears in GPU top-10
    top10_hit = any(i in gpu_top10 for i in ed_rank["best_indices"])
    missed_best = None
    if not top10_hit:
        best_idx = ed_rank["ordered_indices"][0]
        missed_best = {
            "index": best_idx,
            "editor": {k: editor_items[best_idx][k] for k in ("coveredRatio", "lineLength", "exposedSamples", "visibleColorSamples", "layers")},
            "gpu": {k: gpu_items[best_idx][k] for k in ("legal", "failureReason", "coveredRatio", "lineLength", "exposedSamples", "visibleColorSamples", "layers")},
        }

    # Spearman over common legal indices (editor legal)
    common = ed_rank["legal_indices"]
    if ed_rank["all_tied"] or len(common) < 2:
        return {
            "status": "all_tied",
            "n": n,
            "legal_count": len(common),
            "cov_mae_pp": cov_mae_pp,
            "spearman": None,
            "top10_hit": top10_hit,
            "top10_legal_rate": top10_legal_rate,
            "missed_best": missed_best,
            "violations": violations,
        }

    # Compute GPU ranks over the same `common` set so Spearman compares exact ranking
    max_cov_gpu = max(float(gpu_items[i]["coveredRatio"]) for i in common)
    gpu_keys = {i: (0 if gpu_items[i].get("legal") else 1, _quality_tuple(gpu_items[i], max_cov_gpu)) for i in common}
    uniq_gpu = sorted(set(gpu_keys.values()))
    if len(uniq_gpu) < 2:
        return {
            "status": "all_tied",
            "n": n,
            "legal_count": len(common),
            "cov_mae_pp": cov_mae_pp,
            "spearman": None,
            "top10_hit": top10_hit,
            "top10_legal_rate": top10_legal_rate,
            "missed_best": missed_best,
            "violations": violations,
        }
    g_map = {k: idx for idx, k in enumerate(uniq_gpu)}
    g_ranks = rankdata(np.array([g_map[gpu_keys[i]] for i in common], dtype=np.float64), method="average")
    e_ranks = np.array([ed_rank["avg_ranks"][i] for i in common], dtype=np.float64)
    rho = float(spearmanr(g_ranks, e_ranks).statistic)
    if np.isnan(rho):
        rho = 0.0

    best_ed_idx = ed_rank["ordered_indices"][0]
    best_gpu_legal = next((i for i in gpu_top10 if editor_items[i].get("legal")), None)
    final_spill = int(editor_items[best_gpu_legal]["spillSamples"]) if best_gpu_legal is not None else 0

    return {
        "status": "valid",
        "n": n,
        "legal_count": len(common),
        "cov_mae_pp": cov_mae_pp,
        "spearman": rho,
        "top10_hit": top10_hit,
        "top10_legal_rate": top10_legal_rate,
        "final_spill": final_spill,
        "editor_best_cov": float(editor_items[best_ed_idx]["coveredRatio"]),
        "missed_best": missed_best,
        "violations": violations,
    }

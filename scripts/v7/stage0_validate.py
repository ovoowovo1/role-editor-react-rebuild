"""Stage 0 GPU Scoring Validation Gate for V7 (hat, ribbon, contrast separately).

Acceptance criteria per case (10 valid non-tied batches x 100 independent candidates):
  - Coverage MAE (GPU vs Editor) <= 0.10 percentage points
  - Quality ranking Spearman correlation (tie-averaged) >= 0.95
  - >= 90% of valid batches have Editor's best legal layout inside GPU Top-10
  - Final output spillSamples == 0
"""
from __future__ import annotations

import csv
import json
import math
import random
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from gpu_compositor import EditorBridgeClient, GpuCompositor, round_editor_deco
from selection import compute_batch_metrics

CASES = ["hat", "ribbon", "contrast"]
THRESHOLD = 32
BATCH_SIZE = 100
TARGET_VALID_BATCHES = 10
MAX_BATCH_ATTEMPTS = 25


def load_seed_layout(case_id: str, bridge: EditorBridgeClient) -> list[dict[str, Any]]:
    """Load an existing V5.5 strict-40 layout if available, else generate a quick 15s V5.5 layout."""
    candidates = [
        Path(f"reports/v55-strict40/v55-{case_id}-90.json"),
        Path(f"reports/v54-strict40/v54-{case_id}-90.json"),
    ]
    for p in candidates:
        if p.exists():
            data = json.loads(p.read_text(encoding="utf-8"))
            decos = data["best"]["decorations"]
            return [
                {
                    "code": d["code"],
                    "x": float(d["x"]),
                    "y": float(d["y"]),
                    "scaleX": float(d["scaleX"]),
                    "scaleY": float(d["scaleY"]),
                    "rotation": float(d["rotation"]),
                }
                for d in decos[:40]
            ]
    res = bridge.call("run_v55", caseId=case_id, seconds=15, blackThreshold=THRESHOLD)
    return [
        {
            "code": d["code"],
            "x": float(d["x"]),
            "y": float(d["y"]),
            "scaleX": float(d["scaleX"]),
            "scaleY": float(d["scaleY"]),
            "rotation": float(d["rotation"]),
        }
        for d in res["decorations"][:40]
    ]


def _make_random_contained_layer(comp: GpuCompositor, rng: random.Random, pool: list[int]) -> dict[str, Any] | None:
    fx, fy = comp.focus
    for _ in range(25):
        m_idx = pool[rng.randrange(len(pool))]
        m = comp.materials[m_idx]
        s = comp.radius * rng.uniform(0.35, 1.35) / max(6.0, math.sqrt(max(1.0, m["area"])))
        s = max(comp.min_scale, min(comp.max_scale, s))
        aspect = rng.uniform(0.65, 1.55)
        sx = s * aspect * (1 if rng.random() < 0.5 else -1)
        sy = s / aspect
        if abs(sx) < comp.min_scale or abs(sy) < comp.min_scale or abs(sx) > comp.max_scale or abs(sy) > comp.max_scale:
            continue
        x = fx + rng.uniform(-comp.extent * 0.35, comp.extent * 0.35)
        y = fy + rng.uniform(-comp.extent * 0.35, comp.extent * 0.35)
        rot = rng.uniform(-180.0, 180.0)
        d = round_editor_deco({"code": m["code"], "x": x, "y": y, "scaleX": sx, "scaleY": sy, "rotation": rot})
        if comp.is_layer_contained(d):
            return d
    return None


def generate_independent_batch(
    comp: GpuCompositor,
    seed_decos: list[dict[str, Any]],
    batch_seed: int,
    size: int = BATCH_SIZE,
) -> list[list[dict[str, Any]]]:
    """Generate 100 diverse, independent candidates (legal variations + deliberate violations)."""
    rng = random.Random(batch_seed)
    pool = comp.primary_indices or list(range(len(comp.materials)))
    rim_pool = comp.rim_indices or pool
    n_seed = len(seed_decos)
    batch: list[list[dict[str, Any]]] = []

    for idx in range(size):
        # Always include 1 unperturbed reference or minor shrink so batch has a strong legal anchor
        if idx == 0:
            batch.append([dict(d) for d in seed_decos])
            continue

        r = rng.random()
        cand = [dict(d) for d in seed_decos]

        if r < 0.30:
            # Drop 1..min(12, n-4) non-terminal layers (diverse coverage & exposed levels)
            max_drop = max(1, min(12, n_seed - 4))
            k_drop = rng.randint(1, max_drop)
            # Keep top 2 closing layers intact more often so candidates stay legal
            droppable = list(range(2, n_seed)) if n_seed > 4 else list(range(n_seed))
            drop_set = set(rng.sample(droppable, min(k_drop, len(droppable))))
            cand = [d for i, d in enumerate(cand) if i not in drop_set]

        elif r < 0.60:
            # Mild-to-moderate inward/edge pose jitter on 1..5 layers + optional adjacent swap
            k_edit = rng.randint(1, min(5, n_seed))
            for pos in rng.sample(range(n_seed), k_edit):
                d = cand[pos]
                step_scale = comp.step * rng.uniform(0.5, 4.0)
                q = round_editor_deco(
                    {
                        "code": d["code"],
                        "x": d["x"] + rng.uniform(-step_scale, step_scale),
                        "y": d["y"] + rng.uniform(-step_scale, step_scale),
                        "scaleX": d["scaleX"] * rng.uniform(0.92, 1.04),
                        "scaleY": d["scaleY"] * rng.uniform(0.92, 1.04),
                        "rotation": d["rotation"] + rng.uniform(-6.0, 6.0),
                    }
                )
                if comp.is_layer_contained(q):
                    cand[pos] = q
                else:
                    # Shrink slightly inward to keep legal variety
                    q2 = round_editor_deco(
                        {
                            "code": d["code"],
                            "x": d["x"] + 0.1 * (comp.focus[0] - d["x"]) * rng.random(),
                            "y": d["y"] + 0.1 * (comp.focus[1] - d["y"]) * rng.random(),
                            "scaleX": d["scaleX"] * rng.uniform(0.85, 0.96),
                            "scaleY": d["scaleY"] * rng.uniform(0.85, 0.96),
                            "rotation": d["rotation"],
                        }
                    )
                    if comp.is_layer_contained(q2):
                        cand[pos] = q2
            if rng.random() < 0.4 and len(cand) >= 4:
                sw = rng.randint(2, len(cand) - 2)
                cand[sw], cand[sw + 1] = cand[sw + 1], cand[sw]

        elif r < 0.78:
            # Material replacement / flip on 1..2 lower layers + optional drop
            if len(cand) > 6 and rng.random() < 0.5:
                del cand[rng.randint(2, len(cand) - 1)]
            for _ in range(rng.randint(1, 2)):
                pos = rng.randint(min(2, len(cand) - 1), len(cand) - 1)
                d = cand[pos]
                if rng.random() < 0.5:
                    q = round_editor_deco({**d, "scaleX": -d["scaleX"]})
                else:
                    m = comp.materials[rim_pool[rng.randrange(len(rim_pool))]]
                    q = round_editor_deco({**d, "code": m["code"], "scaleX": d["scaleX"] * 0.9, "scaleY": d["scaleY"] * 0.9})
                if comp.is_layer_contained(q):
                    cand[pos] = q

        elif r < 0.90:
            # Deliberate boundary / leak violations (~12%) to test illegality filtering
            pos = rng.randrange(len(cand))
            d = cand[pos]
            if rng.random() < 0.5:
                # Push outside polygon boundary
                cand[pos] = round_editor_deco(
                    {
                        **d,
                        "x": d["x"] + rng.choice([-1, 1]) * comp.extent * rng.uniform(0.15, 0.35),
                        "y": d["y"] + rng.choice([-1, 1]) * comp.extent * rng.uniform(0.15, 0.35),
                    }
                )
            else:
                # Move a lower colored layer to the very top to trigger leak
                moved = cand.pop(rng.randint(min(3, len(cand) - 1), len(cand) - 1))
                cand.insert(0, moved)

        else:
            # Hybrid reduced stack + 1..3 fresh random contained layers at bottom
            keep_n = rng.randint(max(4, n_seed // 2), max(5, n_seed - 2))
            cand = cand[:keep_n]
            for _ in range(rng.randint(1, 3)):
                if len(cand) >= 40:
                    break
                nl = _make_random_contained_layer(comp, rng, rim_pool)
                if nl is not None:
                    cand.append(nl)  # bottom of stack (top-first list)

        batch.append(cand)
    return batch


def validate_case_stage0(case_id: str, bridge: EditorBridgeClient, out_dir: Path) -> dict[str, Any]:
    t0 = time.perf_counter()
    exported = bridge.call("export_case", caseId=case_id, blackThreshold=THRESHOLD)
    comp = GpuCompositor(exported["path"])
    seed_decos = load_seed_layout(case_id, bridge)

    valid_batches: list[dict[str, Any]] = []
    legacy_valid_batches: list[dict[str, Any]] = []
    zero_legal_count = 0
    all_tied_count = 0
    total_violations: dict[str, int] = {}
    missed_examples: list[dict[str, Any]] = []

    case_idx = CASES.index(case_id) if case_id in CASES else 0
    attempt = 0
    while len(valid_batches) < TARGET_VALID_BATCHES and attempt < MAX_BATCH_ATTEMPTS:
        batch_seed = 170000 + case_idx * 10000 + attempt * 131
        attempt += 1
        candidates = generate_independent_batch(comp, seed_decos, batch_seed, BATCH_SIZE)

        # GPU evaluates independently first (premul V7 + legacy comparator)
        gpu_items = [comp.evaluate_premul_gpu(c) for c in candidates]
        legacy_items = [comp.evaluate_legacy_gpu(c) for c in candidates]

        # Editor validates the exact same batch
        ed_resp = bridge.call("validate_batch", caseId=case_id, candidates=candidates, blackThreshold=THRESHOLD, snap=False)
        editor_items = ed_resp["results"]

        m_gpu = compute_batch_metrics(gpu_items, editor_items)
        m_leg = compute_batch_metrics(legacy_items, editor_items)

        for k, v in m_gpu["violations"].items():
            total_violations[k] = total_violations.get(k, 0) + v

        if m_gpu["status"] == "zero_legal":
            zero_legal_count += 1
            continue
        if m_gpu["status"] == "all_tied":
            all_tied_count += 1
            continue

        valid_batches.append({"batch": attempt, "seed": batch_seed, **m_gpu})
        legacy_valid_batches.append({"batch": attempt, "seed": batch_seed, **m_leg})
        print(
            f"  [{case_id}] batch {len(valid_batches)}/{TARGET_VALID_BATCHES} (attempt {attempt}) "
            f"legal={m_gpu['legal_count']} MAE={m_gpu['cov_mae_pp']:.4f}pp "
            f"Sp={m_gpu['spearman']:.4f} Top10Hit={m_gpu['top10_hit']} elapsed={time.perf_counter()-t0:.1f}s",
            flush=True,
        )
        if m_gpu["missed_best"] is not None:
            missed_examples.append({"batch": attempt, **m_gpu["missed_best"]})

    cov_mae_pp = float(np.mean([b["cov_mae_pp"] for b in valid_batches])) if valid_batches else 999.0
    spearman_vals = [b["spearman"] for b in valid_batches if b["spearman"] is not None]
    spearman_mean = float(np.mean(spearman_vals)) if spearman_vals else 0.0
    spearman_min = float(np.min(spearman_vals)) if spearman_vals else 0.0
    top10_hit_rate = float(np.mean([1.0 if b["top10_hit"] else 0.0 for b in valid_batches])) if valid_batches else 0.0
    top10_legal_rate = float(np.mean([b["top10_legal_rate"] for b in valid_batches])) if valid_batches else 0.0
    max_final_spill = max((int(b.get("final_spill", 0)) for b in valid_batches), default=0)

    leg_cov_mae = float(np.mean([b["cov_mae_pp"] for b in legacy_valid_batches])) if legacy_valid_batches else 999.0
    leg_sp_vals = [b["spearman"] for b in legacy_valid_batches if b["spearman"] is not None]
    leg_spearman = float(np.mean(leg_sp_vals)) if leg_sp_vals else 0.0
    leg_top10_hit = float(np.mean([1.0 if b["top10_hit"] else 0.0 for b in legacy_valid_batches])) if legacy_valid_batches else 0.0

    passed = (
        len(valid_batches) >= TARGET_VALID_BATCHES
        and cov_mae_pp <= 0.10
        and spearman_mean >= 0.95
        and top10_hit_rate >= 0.90
        and max_final_spill == 0
    )

    summary = {
        "caseId": case_id,
        "passed": passed,
        "elapsedSec": round(time.perf_counter() - t0, 2),
        "validBatches": len(valid_batches),
        "attempts": attempt,
        "zeroLegalBatches": zero_legal_count,
        "allTiedBatches": all_tied_count,
        "gpuPremul": {
            "covMaePP": round(cov_mae_pp, 5),
            "spearmanMean": round(spearman_mean, 5),
            "spearmanMin": round(spearman_min, 5),
            "top10HitRate": round(top10_hit_rate, 4),
            "top10LegalRate": round(top10_legal_rate, 4),
            "maxFinalSpill": max_final_spill,
        },
        "legacyGpu": {
            "covMaePP": round(leg_cov_mae, 5),
            "spearmanMean": round(leg_spearman, 5),
            "top10HitRate": round(leg_top10_hit, 4),
        },
        "violations": total_violations,
        "missedBestCount": len(missed_examples),
        "missedBestExamples": missed_examples[:5],
        "batches": valid_batches,
    }
    (out_dir / f"stage0-{case_id}.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"[STAGE0] {case_id:8s} passed={passed} valid={len(valid_batches)}/{attempt} "
        f"zeroLegal={zero_legal_count} allTied={all_tied_count} | "
        f"V7-GPU: MAE={cov_mae_pp:.4f}pp Spearman={spearman_mean:.4f} (min {spearman_min:.4f}) "
        f"Top10Hit={top10_hit_rate*100:.1f}% Top10Legal={top10_legal_rate*100:.1f}% Spill={max_final_spill} | "
        f"Legacy: MAE={leg_cov_mae:.4f}pp Spearman={leg_spearman:.4f} Top10Hit={leg_top10_hit*100:.1f}%",
        flush=True,
    )
    return summary


def main() -> int:
    out_dir = Path("reports/v7/stage0")
    out_dir.mkdir(parents=True, exist_ok=True)
    cases = sys.argv[1:] if len(sys.argv) > 1 else CASES
    results = []
    with EditorBridgeClient() as bridge:
        for case_id in cases:
            results.append(validate_case_stage0(case_id, bridge, out_dir))

    all_passed = all(r["passed"] for r in results)
    overall = {"allPassed": all_passed, "cases": results}
    (out_dir / "summary.json").write_text(json.dumps(overall, indent=2, ensure_ascii=False), encoding="utf-8")

    with (out_dir / "summary.csv").open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(
            [
                "caseId",
                "passed",
                "validBatches",
                "zeroLegalBatches",
                "allTiedBatches",
                "v7_covMaePP",
                "v7_spearmanMean",
                "v7_spearmanMin",
                "v7_top10HitRate",
                "v7_top10LegalRate",
                "v7_maxFinalSpill",
                "legacy_covMaePP",
                "legacy_spearmanMean",
                "legacy_top10HitRate",
                "missedBestCount",
                "elapsedSec",
            ]
        )
        for r in results:
            g = r["gpuPremul"]
            l = r["legacyGpu"]
            w.writerow(
                [
                    r["caseId"],
                    r["passed"],
                    r["validBatches"],
                    r["zeroLegalBatches"],
                    r["allTiedBatches"],
                    g["covMaePP"],
                    g["spearmanMean"],
                    g["spearmanMin"],
                    g["top10HitRate"],
                    g["top10LegalRate"],
                    g["maxFinalSpill"],
                    l["covMaePP"],
                    l["spearmanMean"],
                    l["top10HitRate"],
                    r["missedBestCount"],
                    r["elapsedSec"],
                ]
            )
    print(f"[STAGE0] ALL_PASSED={all_passed} -> {out_dir / 'summary.csv'}", flush=True)
    return 0 if all_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())

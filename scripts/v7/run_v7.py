"""V7 Offline Search Runner: V7-A (from scratch), V7-B (V5.5 90s seed + GPU), V5.5 baseline, and Gate Checkers."""
from __future__ import annotations

import argparse
import json
import random
import sys
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evolution import make_scratch_layout, mutate_layout, refine_poses_cuda
from gpu_compositor import EditorBridgeClient, GpuCompositor
from map_elites import MapElitesArchive, SingleBestArchive
from selection import is_better_layout, rank_legal_candidates

ROUND1_CASES = ["hat", "ribbon", "contrast"]
ALL6_CASES = ["hat", "ribbon", "contrast", "egg", "irregular", "concave"]


def check_15m_continuation(v7_15m: dict[str, Any] | None, v7_10m: dict[str, Any] | None, v55_15m: dict[str, Any]) -> dict[str, Any]:
    """Evaluate exact 15-minute continuation gate rules (1, 2, 3) against V5.5 15m baseline."""
    if not v7_15m or not v7_15m.get("legal") or int(v7_15m.get("spillSamples", 1)) != 0:
        return {"continue": False, "reasons": [], "note": "no_legal_zero_spill_layout"}
    reasons: list[str] = []
    cov_v7 = float(v7_15m["coveredRatio"])
    cov_v55 = float(v55_15m["coveredRatio"])
    exp_v7, exp_v55 = int(v7_15m["exposedSamples"]), int(v55_15m["exposedSamples"])
    vis_v7, vis_v55 = int(v7_15m["visibleColorSamples"]), int(v55_15m["visibleColorSamples"])
    line_v7, line_v55 = float(v7_15m["lineLength"]), float(v55_15m["lineLength"])
    leak_v7, leak_v55 = int(v7_15m["leakSamples"]), int(v55_15m["leakSamples"])

    # Rule 1: coverage >= V5.5 + 0.5pp
    if cov_v7 >= cov_v55 + 0.005:
        reasons.append("rule1_cov_plus_0.5pp")

    # Rule 2: coverage non-decreasing, exposed OR lineLength reduced >= 20% vs non-zero baseline, no other quality regression
    no_reg = (
        cov_v7 >= cov_v55 - 1e-9
        and leak_v7 <= leak_v55
        and exp_v7 <= exp_v55
        and vis_v7 <= vis_v55
        and line_v7 <= line_v55 + 1e-6
    )
    exp_ok = exp_v55 > 0 and exp_v7 <= exp_v55 * 0.80
    line_ok = line_v55 > 0.0 and line_v7 <= line_v55 * 0.80
    if no_reg and (exp_ok or line_ok):
        reasons.append("rule2_defect_reduced_20pct")

    # Rule 3: cov within 1pp behind V5.5 AND improved >= 0.5pp between 10m and 15m (requires valid 10m result)
    if v7_10m and v7_10m.get("legal"):
        cov_10m = float(v7_10m["coveredRatio"])
        if cov_v7 >= cov_v55 - 0.01 and (cov_v7 - cov_10m) >= 0.005:
            reasons.append("rule3_momentum_10m_to_15m")

    return {"continue": len(reasons) > 0, "reasons": reasons}


def check_6case_expansion(round1_results: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Expand to 6 cases only if >= 2 distinct Round-1 cases meet non-speed improvement criteria (Rules 1 or 2)."""
    qualified_cases: list[str] = []
    for case_id in ROUND1_CASES:
        entry = round1_results.get(case_id)
        if not entry:
            continue
        v55 = entry.get("v55")
        if not v55:
            continue
        case_ok = False
        for route in ("v7a", "v7b"):
            r = entry.get(route)
            if not r:
                continue
            gate = check_15m_continuation(r, None, v55)
            # Only Rule 1 or Rule 2 count (Rule 3 momentum does NOT count for expansion!)
            if any(x in ("rule1_cov_plus_0.5pp", "rule2_defect_reduced_20pct") for x in gate["reasons"]):
                case_ok = True
        if case_ok:
            qualified_cases.append(case_id)
    return {"expandToSix": len(qualified_cases) >= 2, "qualifiedCases": qualified_cases}


def run_v7_search(
    case_id: str,
    route: str,
    minutes: float,
    archive_kind: str,
    seed_seconds: float,
    threshold: int,
    bridge: EditorBridgeClient,
    out_dir: Path,
) -> dict[str, Any]:
    assert route in ("v7a", "v7b")
    start_wall = time.perf_counter()
    total_sec = minutes * 60.0
    rng = random.Random(20261218 + hash((case_id, route, archive_kind)) % 100000)

    exported = bridge.call("export_case", caseId=case_id, blackThreshold=threshold)
    comp = GpuCompositor(exported["path"])
    archive = MapElitesArchive(8, 8, max_gap_ref=comp.extent * 0.4) if archive_kind == "map_elites" else SingleBestArchive(4)

    failures: dict[str, int] = {}
    eval_10m: dict[str, Any] | None = None
    best_verified: dict[str, Any] | None = None
    best_decos: list[dict[str, Any]] = []
    best_gpu: dict[str, Any] | None = None
    pending_verify: list[tuple[list[dict[str, Any]], dict[str, Any]]] = []
    seen_verify: set[tuple[Any, ...]] = set()
    last_verify_t = start_wall
    last_log_t = start_wall

    def _sig(decos: list[dict[str, Any]]) -> tuple[Any, ...]:
        return tuple((d["code"], d["x"], d["y"], d["scaleX"], d["scaleY"], d["rotation"]) for d in decos)

    def record_verified(ed_res: dict[str, Any], gpu_desc: dict[str, Any]) -> None:
        nonlocal best_verified, best_decos, best_gpu
        if not ed_res.get("legal"):
            reason = str(ed_res.get("failureReason") or "unknown")
            failures[reason] = failures.get(reason, 0) + 1
            return
        merged = {**ed_res, "edgeCoverage": gpu_desc.get("edgeCoverage", 0.0), "maxGapLength": gpu_desc.get("maxGapLength", 0.0)}
        archive.add(ed_res["roundedDecorations"], merged)
        if best_verified is None or is_better_layout(merged, best_verified):
            best_verified = merged
            best_decos = ed_res["roundedDecorations"]
        if best_gpu is None or is_better_layout(merged, best_gpu):
            best_gpu = merged

    def flush_verify(force: bool = False) -> None:
        nonlocal last_verify_t
        if not pending_verify:
            return
        now = time.perf_counter()
        if not force and (now - last_verify_t) < 12.0 and len(pending_verify) < 4:
            return
        batch = pending_verify[:4]
        del pending_verify[:4]
        ed_results = bridge.call(
            "validate_batch",
            caseId=case_id,
            candidates=[c for c, _ in batch],
            blackThreshold=threshold,
            snap=True,
        )["results"]
        for (_, g_sc), er in zip(batch, ed_results):
            record_verified(er, g_sc)
        last_verify_t = time.perf_counter()

    # Seed phase
    if route == "v7b":
        # V7-B includes V5.5 seed generation time inside the total clock!
        v55_seed = bridge.call("run_v55", caseId=case_id, seconds=seed_seconds, blackThreshold=threshold)
        if v55_seed.get("eval") and v55_seed["eval"].get("legal"):
            g_desc = comp.evaluate_premul_gpu(v55_seed["eval"]["roundedDecorations"], compute_descriptors=True)
            record_verified(v55_seed["eval"], g_desc)
    else:
        # V7-A: from scratch only
        init_batch = [make_scratch_layout(comp, rng, 40) for _ in range(3)]
        gpu_init = [comp.evaluate_premul_gpu(c, compute_descriptors=True, compute_lines=False) for c in init_batch]
        top_idx = rank_legal_candidates(gpu_init)["ordered_indices"][:3]
        if top_idx:
            ed_init = bridge.call("validate_batch", caseId=case_id, candidates=[init_batch[i] for i in top_idx], blackThreshold=threshold, snap=True)["results"]
            for i, er in zip(top_idx, ed_init):
                record_verified(er, gpu_init[i])

    generations = 0
    while (time.perf_counter() - start_wall) < total_sec:
        elapsed = time.perf_counter() - start_wall
        if eval_10m is None and elapsed >= 600.0:
            flush_verify(force=True)
            if best_verified is not None:
                eval_10m = dict(best_verified)

        generations += 1
        # Produce a batch of discrete mutations on CPU/GPU
        batch_decos: list[list[dict[str, Any]]] = []
        for _ in range(12):
            parent_entry = archive.sample(rng)
            parent = parent_entry.decorations if parent_entry else make_scratch_layout(comp, rng, 40)
            batch_decos.append(mutate_layout(parent, comp, rng, 40))

        # Periodically apply projected CUDA Adam gradient refinement to top archive member
        if best_decos and generations % 4 == 0:
            refined = refine_poses_cuda(best_decos, comp, steps=60)
            batch_decos.append(refined)

        use_lines = best_gpu is not None and float(best_gpu.get("coveredRatio", 0.0)) >= 0.75
        gpu_scores = [comp.evaluate_premul_gpu(c, compute_descriptors=True, compute_lines=use_lines) for c in batch_decos]

        # Fast GPU archive update + queue genuinely improving candidates for exact Editor verification
        improved_global = False
        for c, g_sc in zip(batch_decos, gpu_scores):
            if not g_sc.get("legal"):
                continue
            added_to_archive = archive.add(c, g_sc)
            is_new_global = best_gpu is None or is_better_layout(g_sc, best_gpu)
            if is_new_global:
                best_gpu = g_sc
                improved_global = True
            if is_new_global or added_to_archive:
                sig = _sig(c)
                if sig not in seen_verify:
                    seen_verify.add(sig)
                    if is_new_global:
                        pending_verify.insert(0, (c, g_sc))
                    elif len(pending_verify) < 8:
                        pending_verify.append((c, g_sc))

        if improved_global or (time.perf_counter() - last_verify_t) >= 12.0:
            flush_verify(force=improved_global)

        now = time.perf_counter()
        if (now - last_log_t) >= 60.0:
            last_log_t = now
            bv = best_verified
            if bv:
                print(
                    f"  [V7] {route}/{archive_kind} {case_id} t={now - start_wall:.0f}s gen={generations} "
                    f"layers={bv['layers']} cov={bv['coveredRatio']*100:.2f}% "
                    f"vis={bv['visibleColorSamples']} exp={bv['exposedSamples']} line={bv['lineLength']:.2f}",
                    flush=True,
                )

    flush_verify(force=True)

    # Final lossless layer reduction via editor compactLayout
    if best_decos:
        compacted = bridge.call("compact", caseId=case_id, decorations=best_decos, blackThreshold=threshold)
        if compacted.get("ok") and compacted["eval"].get("legal") and compacted["eval"]["spillSamples"] == 0:
            if is_better_layout(compacted["eval"], best_verified):
                best_verified = compacted["eval"]
                best_decos = compacted["eval"]["roundedDecorations"]

    elapsed_total = round(time.perf_counter() - start_wall, 2)
    out = {
        "caseId": case_id,
        "route": route,
        "archiveKind": archive_kind,
        "minutes": minutes,
        "elapsedSec": elapsed_total,
        "generations": generations,
        "archiveStats": archive.stats(),
        "failures": failures,
        "eval10m": eval_10m,
        "best": best_verified,
        "decorations": best_decos,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{route}-{archive_kind}-{case_id}-{int(round(minutes))}m.json"
    out_file.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"[V7] {route}/{archive_kind} {case_id} ({elapsed_total}s, gen={generations}): "
        f"layers={best_verified['layers'] if best_verified else 0} "
        f"cov={best_verified['coveredRatio']*100:.2f}% "
        f"vis={best_verified['visibleColorSamples']} exp={best_verified['exposedSamples']} "
        f"line={best_verified['lineLength']:.2f} spill={best_verified['spillSamples']}"
        if best_verified
        else f"[V7] {route}/{archive_kind} {case_id}: NO LEGAL LAYOUT",
        flush=True,
    )
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="V7 Offline CUDA Search Runner")
    parser.add_argument("--mode", choices=["stage0", "v55_baseline", "v7a", "v7b"], required=True)
    parser.add_argument("--cases", nargs="+", default=ROUND1_CASES)
    parser.add_argument("--minutes", type=float, default=15.0)
    parser.add_argument("--seed-seconds", type=float, default=90.0)
    parser.add_argument("--archive", choices=["map_elites", "single_best"], default="map_elites")
    parser.add_argument("--threshold", type=int, default=32)
    args = parser.parse_args()

    if args.mode == "stage0":
        import stage0_validate
        sys.argv = ["stage0_validate.py", *args.cases]
        return stage0_validate.main()

    out_dir = Path("reports/v7/runs")
    out_dir.mkdir(parents=True, exist_ok=True)
    with EditorBridgeClient() as bridge:
        if args.mode == "v55_baseline":
            for case_id in args.cases:
                res = bridge.call("run_v55", caseId=case_id, seconds=args.minutes * 60.0, blackThreshold=args.threshold)
                out_file = out_dir / f"v55-{case_id}-{int(round(args.minutes))}m.json"
                out_file.write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
                ev = res.get("eval")
                print(
                    f"[V55] {case_id} ({res['elapsedSec']:.1f}s): "
                    f"layers={ev['layers']} cov={ev['coveredRatio']*100:.2f}% vis={ev['visibleColorSamples']} "
                    f"exp={ev['exposedSamples']} line={ev['lineLength']:.2f}"
                    if ev
                    else f"[V55] {case_id}: NO RESULT",
                    flush=True,
                )
        else:
            for case_id in args.cases:
                run_v7_search(case_id, args.mode, args.minutes, args.archive, args.seed_seconds, args.threshold, bridge, out_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""V7 evolutionary discrete mutations (overlap-aware adjacent swaps) + CUDA Adam continuous pose refinement."""
from __future__ import annotations

import math
import random
from typing import Any, Sequence

import torch

from gpu_compositor import GpuCompositor, round_editor_deco


def _layer_bbox(d: dict[str, Any], comp: GpuCompositor) -> tuple[float, float, float, float]:
    idx = comp.code_to_idx[d["code"]]
    rad = math.radians(float(d["rotation"]))
    c, s = math.cos(rad), math.sin(rad)
    px, py, sx, sy = float(d["x"]), float(d["y"]), float(d["scaleX"]), float(d["scaleY"])
    xs = []
    ys = []
    for hx, hy in comp.hulls[idx]:
        xs.append(px + c * sx * hx - s * sy * hy)
        ys.append(py + s * sx * hx + c * sy * hy)
    return min(xs), min(ys), max(xs), max(ys)


@torch.no_grad()
def estimate_adjacent_swaps(
    decos: Sequence[dict[str, Any]], comp: GpuCompositor
) -> list[tuple[int, float]]:
    """Estimate visible benefit of swapping adjacent layers (k, k+1) using upper transmittance.
    Skips non-overlapping pairs immediately.
    """
    n = len(decos)
    if n < 2:
        return []
    bboxes = [_layer_bbox(d, comp) for d in decos]
    overlapping: list[int] = []
    for k in range(n - 1):
        ax0, ay0, ax1, ay1 = bboxes[k]
        bx0, by0, bx1, by1 = bboxes[k + 1]
        if ax1 < bx0 or bx1 < ax0 or ay1 < by0 or by1 < ay0:
            continue  # Skip completely non-overlapping pairs
        overlapping.append(k)
    if not overlapping:
        return []

    pm_rgb, alpha = comp._sample_layers_gpu(decos, use_premul=True)
    through = torch.cumprod(1.0 - alpha, dim=0)
    through_before = torch.cat([torch.ones_like(through[:1]), through[:-1]], dim=0)
    target = comp.target_mask_t
    thresh = float(comp.threshold)

    gains: list[tuple[int, float]] = []
    for k in overlapping:
        t_above = through_before[k]  # remaining transmittance from layers 0..k-1
        a0, a1 = alpha[k], alpha[k + 1]
        both = target & (t_above > 0.02) & (a0 > 0.02) & (a1 > 0.02)
        if not both.any():
            continue
        p0, p1 = pm_rgb[k], pm_rgb[k + 1]
        # Before: k over k+1; After: k+1 over k
        bef_pm = p0 + (1.0 - a0)[None] * p1
        aft_pm = p1 + (1.0 - a1)[None] * p0
        bef_bad = ((bef_pm.amax(0) > thresh * (a0 + (1.0 - a0) * a1)) * t_above * both).sum().item()
        aft_bad = ((aft_pm.amax(0) > thresh * (a1 + (1.0 - a1) * a0)) * t_above * both).sum().item()
        delta = bef_bad - aft_bad
        if delta > 0.0:
            gains.append((k, float(delta)))
    gains.sort(key=lambda x: -x[1])
    return gains


def _place_at_pivot(
    m: dict[str, Any],
    at_x: float,
    at_y: float,
    sx: float,
    sy: float,
    deg: float,
    pivot_key: str = "core",
) -> dict[str, Any]:
    """Place a material so its local pivot (default: colored core) lands at (at_x, at_y)."""
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    pv = m.get(pivot_key) or m.get("core") or {"x": 0.0, "y": 0.0}
    pv_x, pv_y = float(pv["x"]), float(pv["y"])
    px = at_x - pv_x * sx * c + pv_y * sy * s
    py = at_y - pv_x * sx * s - pv_y * sy * c
    return round_editor_deco(
        {
            "code": m["code"],
            "x": px,
            "y": py,
            "scaleX": sx,
            "scaleY": sy,
            "rotation": deg,
        }
    )


def _max_contained_scale(
    m: dict[str, Any],
    at_x: float,
    at_y: float,
    deg: float,
    flip_x: float,
    aspect: float,
    comp: GpuCompositor,
    hi_scale: float | None = None,
    pivot_key: str = "core",
) -> dict[str, Any] | None:
    """Binary-search the largest scale s keeping the layer strictly inside comp.polygon."""
    lo = comp.min_scale
    hi = min(comp.max_scale, hi_scale if hi_scale is not None else comp.max_scale)
    # Respect aspect ratio bounds so sx, sy both stay within [min_scale, max_scale]
    hi = min(hi, comp.max_scale / max(aspect, 1.0 / aspect))
    lo = max(lo, comp.min_scale * max(aspect, 1.0 / aspect))
    if lo > hi:
        return None

    best_d: dict[str, Any] | None = None
    for _ in range(8):
        mid = 0.5 * (lo + hi)
        sx = mid * aspect * flip_x
        sy = mid / aspect
        cand = _place_at_pivot(m, at_x, at_y, sx, sy, deg, pivot_key=pivot_key)
        if comp.is_layer_contained(cand):
            best_d = cand
            lo = mid
        else:
            hi = mid
    return best_d


def _max_legal_scale(
    decos: Sequence[dict[str, Any]],
    m: dict[str, Any],
    at_x: float,
    at_y: float,
    deg: float,
    flip_x: float,
    aspect: float,
    comp: GpuCompositor,
    hi_scale: float,
    init_scale: float,
) -> tuple[dict[str, Any], float] | None:
    """Binary-search the largest GPU-legal (zero-leak, contained) scale for appending m under decos."""
    max_d = _max_contained_scale(m, at_x, at_y, deg, flip_x, aspect, comp, hi_scale=hi_scale)
    if max_d is None:
        return None
    hi = abs(float(max_d["scaleX"])) / aspect
    lo = comp.min_scale * max(aspect, 1.0 / aspect)
    if lo > hi:
        return None

    best_cand: dict[str, Any] | None = None
    best_cov = -1.0
    s_try = min(hi, max(lo, init_scale))
    base_list = list(decos)

    for step_i in range(5):
        if step_i > 0:
            s_try = 0.5 * (lo + hi)
        sx = s_try * aspect * flip_x
        sy = s_try / aspect
        cand = _place_at_pivot(m, at_x, at_y, sx, sy, deg, pivot_key="core")
        if not comp.is_layer_contained(cand):
            hi = s_try
            continue
        ev = comp.evaluate_premul_gpu(base_list + [cand], compute_lines=False)
        if ev["legal"]:
            if ev["coveredRatio"] > best_cov:
                best_cov = ev["coveredRatio"]
                best_cand = cand
            lo = s_try
        else:
            hi = s_try

    if best_cand is None:
        return None
    return best_cand, best_cov


def grow_frontier_layer(
    decos: Sequence[dict[str, Any]],
    comp: GpuCompositor,
    rng: random.Random,
    n_trials: int = 6,
    cur_cov: float | None = None,
) -> tuple[dict[str, Any], float] | None:
    """Propose EDT-anchored layers underneath decos with legality binary search and return highest legal gain."""
    fp = comp.get_frontier_points(decos)
    uncovered = fp["uncovered_xy"]
    anchors = fp["anchor_xy"]
    anchor_r = fp["anchor_r"]
    peak_xy = fp["peak_xy"]
    peak_r = float(fp["peak_r"])
    exposed = fp["exposed_xy"]
    if len(uncovered) == 0 or len(anchors) == 0:
        return None
    base_cov = float(fp["covered_ratio"]) if cur_cov is None else cur_cov

    pool = comp.primary_indices or list(range(len(comp.materials)))
    rim_pool = comp.rim_indices or pool
    n_anc = len(anchors)
    if n_anc > 128:
        sub_idx = rng.sample(range(n_anc), 128)
        sub_anc = anchors[sub_idx]
        sub_r = anchor_r[sub_idx]
    else:
        sub_anc = anchors
        sub_r = anchor_r

    best_cand: dict[str, Any] | None = None
    best_cov = base_cov + 1e-4

    for _ in range(n_trials):
        if len(exposed) > 0 and rng.random() < 0.60:
            tx, ty = exposed[rng.randrange(len(exposed))]
        else:
            tx, ty = uncovered[rng.randrange(len(uncovered))]
        tx, ty = float(tx), float(ty)

        if base_cov < 0.20 or rng.random() < 0.45:
            # Anchor squarely inside the largest inscribed black circle
            ax = float(peak_xy[0]) + rng.uniform(-0.25 * peak_r, 0.25 * peak_r)
            ay = float(peak_xy[1]) + rng.uniform(-0.25 * peak_r, 0.25 * peak_r)
            loc_r = max(peak_r, comp.radius)
        else:
            # Balance large local black radius with proximity to uncovered target
            dx = sub_anc[:, 0] - tx
            dy = sub_anc[:, 1] - ty
            dist = (dx * dx + dy * dy) ** 0.5
            score_anc = sub_r - 0.35 * dist
            best_i = int(score_anc.argmax())
            ax, ay = float(sub_anc[best_i, 0]), float(sub_anc[best_i, 1])
            loc_r = max(float(sub_r[best_i]), comp.step)

        aim_rad = math.atan2(ty - ay, tx - ax)
        src_pool = rim_pool if (base_cov >= 0.20 and rng.random() < 0.60) else pool
        m = comp.materials[src_pool[rng.randrange(len(src_pool))]]
        flip_x = -1.0 if rng.random() < 0.5 else 1.0
        tip = float(m.get("tip", 0.0))
        base_tip = (math.pi - tip) if flip_x < 0 else tip
        deg = math.degrees(aim_rad - base_tip) + rng.uniform(-25.0, 25.0)
        aspect = rng.uniform(0.70, 1.45)

        color_r = math.sqrt(max(1.0, float(m.get("colorArea", 16.0))) / math.pi)
        init_scale = min(comp.max_scale, max(comp.min_scale, (loc_r / max(2.0, color_r)) * rng.uniform(0.9, 1.5)))
        hi_scale = min(
            comp.max_scale,
            comp.extent * rng.uniform(0.45, 1.1) / max(4.0, math.sqrt(max(1.0, float(m.get("area", 100.0))))),
        )
        res = _max_legal_scale(decos, m, ax, ay, deg, flip_x, aspect, comp, hi_scale=hi_scale, init_scale=init_scale)
        if res is not None and res[1] > best_cov:
            best_cand, best_cov = res

    if best_cand is None:
        return None
    return best_cand, best_cov


def _build_contraction_cone(
    m: dict[str, Any],
    deg: float,
    flip_x: float,
    aspect: float,
    comp: GpuCompositor,
    max_cone_layers: int = 22,
) -> list[dict[str, Any]]:
    """Build a top-first telescoping self-similar contraction cone anchored at comp.focus."""
    fx, fy = comp.focus
    base = _max_contained_scale(m, fx, fy, deg, flip_x, aspect, comp, hi_scale=comp.max_scale, pivot_key="pivot")
    if base is None:
        return []
    color_area = float(m.get("colorArea", 0.0))
    ratio = float(m.get("ratio", 0.78))
    stack_b2t = [base]  # bottom-to-top
    if color_area > 0.0 and 0.35 <= ratio < 0.96:
        base_sx = float(base["scaleX"])
        base_sy = float(base["scaleY"])
        for i in range(1, max_cone_layers):
            prev = stack_b2t[-1]
            if abs(float(prev["scaleX"]) * float(prev["scaleY"])) * color_area < (comp.radius ** 2) * 0.65:
                break
            s_i = ratio ** i
            sx = base_sx * s_i
            sy = base_sy * s_i
            if abs(sx) < comp.min_scale or abs(sy) < comp.min_scale:
                break
            nxt = _place_at_pivot(m, fx, fy, sx, sy, deg, pivot_key="pivot")
            if not comp.is_layer_contained(nxt):
                break
            if nxt["scaleX"] == prev["scaleX"] and nxt["scaleY"] == prev["scaleY"]:
                break
            stack_b2t.append(nxt)
    return list(reversed(stack_b2t))


def make_scratch_layout(comp: GpuCompositor, rng: random.Random, max_layers: int = 40) -> list[dict[str, Any]]:
    """Generate a legal from-scratch contained layout for V7-A (no V5.5 seed, no manual layers).

    Phase 1: Build a legal telescoping contraction cone from comp.focus covering the core polygon.
    Phase 2: EDT-guided underneath expansion with legality binary search to seal remaining area.
    """
    pool = comp.primary_indices or list(range(len(comp.materials)))
    cone_pool = [idx for idx in pool if 0.45 <= float(comp.materials[idx].get("ratio", 1.0)) <= 0.92] or pool
    target_n = rng.randint(min(30, max_layers), max_layers)
    decos: list[dict[str, Any]] = []
    cur_cov = 0.0

    # Phase 1: Try up to 16 telescoping contraction cones and keep the highest-coverage legal cone
    aspects = [0.45, 0.70, 1.0, 1.45, 2.2]
    for _ in range(16):
        m = comp.materials[cone_pool[rng.randrange(len(cone_pool))]]
        deg = rng.uniform(-180.0, 180.0)
        flip_x = -1.0 if rng.random() < 0.5 else 1.0
        aspect = aspects[rng.randrange(len(aspects))] * rng.uniform(0.9, 1.1)
        cone = _build_contraction_cone(m, deg, flip_x, aspect, comp, max_cone_layers=min(22, max_layers - 4))
        if not cone:
            continue
        ev = comp.evaluate_premul_gpu(cone, compute_lines=False)
        if not ev["legal"] and len(cone) < min(24, max_layers - 2):
            # Try adding 1 extra ratio-shrunk cap layer on top for non-circular dumps
            top = cone[0]
            ratio = float(m.get("ratio", 0.78))
            sx, sy = float(top["scaleX"]) * ratio, float(top["scaleY"]) * ratio
            if abs(sx) >= comp.min_scale and abs(sy) >= comp.min_scale:
                cap = _place_at_pivot(m, comp.focus[0], comp.focus[1], sx, sy, deg, pivot_key="pivot")
                if comp.is_layer_contained(cap):
                    cone2 = [cap] + cone
                    ev2 = comp.evaluate_premul_gpu(cone2, compute_lines=False)
                    if ev2["legal"]:
                        cone, ev = cone2, ev2
        if ev["legal"] and ev["coveredRatio"] > cur_cov:
            decos = cone
            cur_cov = ev["coveredRatio"]

    # Fallback if no cone succeeded: small dump-core anchor
    if not decos:
        fx, fy = comp.focus
        for _ in range(24):
            m = comp.materials[pool[rng.randrange(len(pool))]]
            s = max(comp.min_scale, min(comp.max_scale, comp.radius * rng.uniform(0.2, 0.8) / max(4.0, math.sqrt(max(1.0, float(m.get("colorArea", 16.0)))))))
            d = _place_at_pivot(m, fx, fy, s, s, rng.uniform(-180.0, 180.0), pivot_key="core")
            if comp.is_layer_contained(d):
                ev = comp.evaluate_premul_gpu([d], compute_lines=False)
                if ev["legal"]:
                    decos = [d]
                    cur_cov = ev["coveredRatio"]
                    break

    if not decos:
        return decos

    # Phase 2: EDT-guided underneath growth from the large legal cone
    stalls = 0
    while len(decos) < target_n and stalls < 4:
        grew = grow_frontier_layer(decos, comp, rng, n_trials=6, cur_cov=cur_cov)
        if grew is None:
            stalls += 1
            continue
        cand, new_cov = grew
        decos.append(cand)
        if new_cov - cur_cov < 0.001:
            stalls += 1
        else:
            stalls = 0
        cur_cov = new_cov
    return decos


def mutate_layout(
    parent: Sequence[dict[str, Any]],
    comp: GpuCompositor,
    rng: random.Random,
    max_layers: int = 40,
) -> list[dict[str, Any]]:
    """Discrete evolutionary mutation: overlap-aware swap, material swap/flip, pose jitter, or frontier growth/replace."""
    cand = [dict(d) for d in parent]
    if not cand:
        return make_scratch_layout(comp, rng, max_layers)

    pool = comp.primary_indices or list(range(len(comp.materials)))
    rim_pool = comp.rim_indices or pool
    op = rng.random()

    if op < 0.18 and len(cand) >= 3:
        # Overlap-aware adjacent layer swap
        swaps = estimate_adjacent_swaps(cand, comp)
        if swaps:
            k = swaps[rng.randrange(min(3, len(swaps)))][0]
            cand[k], cand[k + 1] = cand[k + 1], cand[k]
            return cand

    if op < 0.36:
        # Material replacement or flip on 1..2 layers
        for _ in range(rng.randint(1, 2)):
            pos = rng.randrange(len(cand))
            d = cand[pos]
            if rng.random() < 0.45:
                q = round_editor_deco({**d, "scaleX": -d["scaleX"]})
            else:
                src_pool = rim_pool if pos >= len(cand) // 2 else pool
                m = comp.materials[src_pool[rng.randrange(len(src_pool))]]
                q = round_editor_deco(
                    {
                        **d,
                        "code": m["code"],
                        "scaleX": d["scaleX"] * rng.uniform(0.85, 1.05),
                        "scaleY": d["scaleY"] * rng.uniform(0.85, 1.05),
                    }
                )
            if comp.is_layer_contained(q):
                cand[pos] = q
        return cand

    if op < 0.58:
        # Shift / scale / rotate 1..3 layers
        for pos in rng.sample(range(len(cand)), min(rng.randint(1, 3), len(cand))):
            d = cand[pos]
            step = comp.step * rng.uniform(0.5, 6.0)
            q = round_editor_deco(
                {
                    "code": d["code"],
                    "x": d["x"] + rng.uniform(-step, step),
                    "y": d["y"] + rng.uniform(-step, step),
                    "scaleX": d["scaleX"] * rng.uniform(0.90, 1.12),
                    "scaleY": d["scaleY"] * rng.uniform(0.90, 1.12),
                    "rotation": d["rotation"] + rng.uniform(-12.0, 12.0),
                }
            )
            if comp.is_layer_contained(q):
                cand[pos] = q
        return cand

    if op < 0.82:
        # Oriented frontier-guided growth (or replace 1 interior layer if at max_layers)
        if len(cand) >= max_layers and len(cand) > 4:
            drop_idx = rng.randint(2, len(cand) - 1)
            trial = cand[:drop_idx] + cand[drop_idx + 1 :]
            grew = grow_frontier_layer(trial, comp, rng, n_trials=6)
            if grew is not None:
                trial.append(grew[0])
                return trial
        elif len(cand) < max_layers:
            grew = grow_frontier_layer(cand, comp, rng, n_trials=6)
            if grew is not None:
                cand.append(grew[0])
                return cand

    # Drop 1 non-terminal layer if > 6 layers
    if len(cand) > 6:
        del cand[rng.randint(2, len(cand) - 1)]
    return cand


def _clamp_and_project_layer(
    orig: dict[str, Any],
    row: list[float],
    comp: GpuCompositor,
) -> dict[str, Any]:
    """Clamp scale/aspect/range and binary-search back to strict polygon containment if needed."""
    x, y, sx, sy, rad = float(row[0]), float(row[1]), float(row[2]), float(row[3]), float(row[4])
    r_dist = math.hypot(x, y)
    if r_dist > comp.range_limit and r_dist > 1e-9:
        f = (comp.range_limit - 1e-3) / r_dist
        x *= f
        y *= f
    sign_x = -1.0 if sx < 0 else 1.0
    sign_y = -1.0 if sy < 0 else 1.0
    ax = max(comp.min_scale, min(comp.max_scale, abs(sx)))
    ay = max(comp.min_scale, min(comp.max_scale, abs(sy)))
    if ax > 5.0 * ay:
        ax = 5.0 * ay
    elif ay > 5.0 * ax:
        ay = 5.0 * ax
    sx = sign_x * ax
    sy = sign_y * ay
    deg = math.degrees(rad)

    cand = round_editor_deco({"code": orig["code"], "x": x, "y": y, "scaleX": sx, "scaleY": sy, "rotation": deg})
    if comp.is_layer_contained(cand):
        return cand

    # Binary-search t in [0, 1] along segment from orig -> cand
    ox, oy = float(orig["x"]), float(orig["y"])
    osx, osy = float(orig["scaleX"]), float(orig["scaleY"])
    odeg = float(orig["rotation"])
    ddeg = ((deg - odeg + 180.0) % 360.0) - 180.0
    lo, hi = 0.0, 1.0
    best = dict(orig)
    for _ in range(8):
        mid = 0.5 * (lo + hi)
        q = round_editor_deco(
            {
                "code": orig["code"],
                "x": ox + mid * (x - ox),
                "y": oy + mid * (y - oy),
                "scaleX": osx + mid * (sx - osx),
                "scaleY": osy + mid * (sy - osy),
                "rotation": odeg + mid * ddeg,
            }
        )
        if comp.is_layer_contained(q):
            best = q
            lo = mid
        else:
            hi = mid
    return best


def refine_poses_cuda(
    decos: Sequence[dict[str, Any]],
    comp: GpuCompositor,
    steps: int = 80,
    lr: float = 0.08,
) -> list[dict[str, Any]]:
    """Jointly refine (x, y, sx, sy, angle) on GPU via Adam with strict per-layer containment projection."""
    if not decos:
        return []
    sprite_ids = torch.tensor([comp.code_to_idx[d["code"]] for d in decos], device=comp.device, dtype=torch.long)
    initial = torch.tensor(
        [[d["x"], d["y"], d["scaleX"], d["scaleY"], math.radians(d["rotation"])] for d in decos],
        device=comp.device,
        dtype=torch.float32,
    )
    boundary = []
    for d in decos:
        pts = torch.tensor(comp.hulls[comp.code_to_idx[d["code"]]], device=comp.device, dtype=torch.float32)
        boundary.append(torch.cat([pts.lerp(pts.roll(1, 0), i / 4.0) for i in range(4)]))
    hull = torch.nn.utils.rnn.pad_sequence(boundary, batch_first=True)
    hull_x, hull_y = hull.unbind(-1)

    units = torch.tensor([comp.step, comp.step, 0.03, 0.03, 0.025], device=comp.device, dtype=torch.float32).expand_as(initial).clone()
    units[:, 2:4] *= initial[:, 2:4].abs().clamp_min(comp.min_scale)

    offset = torch.zeros_like(initial, requires_grad=True)
    opt = torch.optim.Adam([offset], lr=lr)
    stride = 2 if max(comp.height, comp.width) > 320 else 1

    for step in range(steps):
        opt.param_groups[0]["lr"] = 0.005 + (lr - 0.005) * (1.0 - step / max(1, steps)) ** 1.2
        opt.zero_grad()
        pose = initial + units * offset
        cur_stride = stride if step < (steps * 2) // 3 else 1
        loss = comp.differentiable_loss(pose, sprite_ids, hull_x, hull_y, step / max(1, steps - 1), stride=cur_stride)
        loss.backward()
        opt.step()

    final_pose = (initial + units * offset).detach().cpu().tolist()
    return [_clamp_and_project_layer(d, row, comp) for d, row in zip(decos, final_pose)]

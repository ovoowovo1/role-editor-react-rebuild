"""Generate CSV summary, 15m continuation gate verdicts, 6-case expansion check, and visual PNG from reports/v7/runs/."""
from __future__ import annotations

import csv
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))
from gpu_compositor import BLACK_CHROMA_LIMIT, LEAK_BRIGHTNESS_PAD, LEAK_CHROMA_LIMIT, LEAK_MIN_ALPHA, GpuCompositor, round_editor_deco
from run_v7 import ROUND1_CASES, check_15m_continuation, check_6case_expansion


def render_tile(comp: GpuCompositor, decos: list[dict[str, Any]], title: str, subtitle: str, tile_w: int = 360, tile_h: int = 380) -> Image.Image:
    """Render a composited black-fill preview over the real backdrop with defect overlays."""
    H, W = comp.height, comp.width
    with torch.no_grad():
        straight_rgb = torch.zeros((3, H, W), device=comp.device, dtype=torch.float32)
        a_byte = torch.zeros((H, W), device=comp.device, dtype=torch.float32)
        if decos:
            rounded = [round_editor_deco(d) for d in decos]
            pm_rgb, alpha = comp._sample_layers_gpu(rounded, use_premul=True)
            for k in range(len(rounded) - 1, -1, -1):
                a = alpha[k]
                mask = a > 0.0
                if not mask.any():
                    continue
                behind = (a_byte / 255.0) * (1.0 - a)
                out_a = a + behind
                safe_a = out_a.clamp_min(1e-7)
                new_rgb = torch.floor((pm_rgb[k] + straight_rgb * behind[None]) / safe_a[None] + 0.5)
                new_a = torch.floor(255.0 * out_a + 0.5)
                straight_rgb = torch.where(mask[None], new_rgb, straight_rgb)
                a_byte = torch.where(mask, new_a, a_byte)

        opacity = a_byte / 255.0
        remain = 1.0 - opacity
        if comp.bg_t is not None:
            comp_bg = torch.floor(straight_rgb * opacity[None] + comp.bg_t[:3] * remain[None] + 0.5)
        else:
            comp_bg = torch.floor(straight_rgb * opacity[None] + 0.5)

        hi = straight_rgb.amax(dim=0)
        lo = straight_rgb.amin(dim=0)
        solid_np = (comp.target_mask_t & (a_byte >= 245) & (hi <= comp.threshold) & ((hi - lo) <= BLACK_CHROMA_LIMIT)).cpu().numpy()
        leak_np = (comp.target_mask_t & (a_byte >= LEAK_MIN_ALPHA) & ((hi > comp.threshold + LEAK_BRIGHTNESS_PAD) | ((hi - lo) > LEAK_CHROMA_LIMIT))).cpu().numpy()

        c_hi = comp_bg.amax(dim=0)
        c_lo = comp_bg.amin(dim=0)
        vis_np = (comp.target_mask_t & ((c_hi > comp.threshold) | ((c_hi - c_lo) > BLACK_CHROMA_LIMIT))).cpu().numpy()
        rgb_np = comp_bg.clamp(0, 255).byte().permute(1, 2, 0).cpu().numpy()

    canvas = np.full((H, W, 3), (24, 34, 42), dtype=np.uint8)
    inside = comp.zone_np > 0
    canvas[inside] = rgb_np[inside]
    # Overlay: dump=orange, gap=red, exposed=yellow, leak=purple
    gap = (comp.zone_np == 1) & (~solid_np)
    canvas[gap] = (210, 45, 45)
    canvas[vis_np & (~leak_np)] = (235, 195, 35)
    canvas[leak_np] = (185, 50, 220)
    canvas[comp.zone_np == 2] = (235, 120, 35)

    img = Image.fromarray(canvas, mode="RGB")
    header_h = 44
    avail_w = tile_w - 16
    avail_h = tile_h - header_h - 12
    scale = min(avail_w / max(1, W), avail_h / max(1, H))
    rw, rh = max(1, int(round(W * scale))), max(1, int(round(H * scale)))
    img = img.resize((rw, rh), Image.Resampling.NEAREST)

    tile = Image.new("RGB", (tile_w, tile_h), (18, 24, 30))
    draw = ImageDraw.Draw(tile)
    draw.text((8, 6), title, fill=(235, 242, 248))
    draw.text((8, 22), subtitle, fill=(175, 200, 215))
    tile.paste(img, ((tile_w - rw) // 2, header_h + (avail_h - rh) // 2))
    return tile


def main() -> int:
    runs_dir = Path("reports/v7/runs")
    if not runs_dir.exists():
        print("No reports/v7/runs directory found.")
        return 1

    rows = []
    by_case: dict[str, dict[str, Any]] = {}
    raw_by_case: dict[str, dict[str, Any]] = {}
    for p in sorted(runs_dir.glob("*.json")):
        data = json.loads(p.read_text(encoding="utf-8"))
        stem = p.stem
        ev = data.get("best") or data.get("eval")
        if not ev:
            continue
        case_id = data.get("caseId") or stem.split("-")[1]
        route = data.get("route") or ("v55" if stem.startswith("v55-") else "unknown")
        archive = data.get("archiveKind", "-")
        rows.append(
            [
                case_id,
                route,
                archive,
                round(float(data.get("elapsedSec", 0)), 1),
                ev.get("layers", 0),
                round(float(ev.get("coveredRatio", 0.0)) * 100.0, 2),
                ev.get("spillSamples", 0),
                ev.get("leakSamples", 0),
                ev.get("visibleColorSamples", 0),
                ev.get("exposedSamples", 0),
                ev.get("lineCount", 0),
                round(float(ev.get("lineLength", 0.0)), 2),
            ]
        )
        by_case.setdefault(case_id, {})[route] = ev
        raw_by_case.setdefault(case_id, {})[route] = data

    # Per-(case, route) 15m continuation gates
    continuation_gates: dict[str, dict[str, Any]] = {}
    for case_id, routes in by_case.items():
        v55_ev = routes.get("v55")
        if not v55_ev:
            continue
        continuation_gates[case_id] = {}
        for rname in ("v7a", "v7b"):
            r_ev = routes.get(rname)
            r_raw = raw_by_case[case_id].get(rname) or {}
            if r_ev:
                continuation_gates[case_id][rname] = check_15m_continuation(r_ev, r_raw.get("eval10m"), v55_ev)

    out_csv = Path("reports/v7/comparison.csv")
    with out_csv.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["caseId", "route", "archive", "elapsedSec", "layers", "covPct", "spill", "leak", "visible", "exposed", "lineCount", "lineLength"])
        w.writerows(rows)

    expansion = check_6case_expansion(by_case)
    gate_out = Path("reports/v7/gate_summary.json")
    gate_out.write_text(
        json.dumps({"continuation15m": continuation_gates, "expansion": expansion, "cases": by_case}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )

    # Render 3x3 visual comparison PNG for Round-1 cases if cached bundles exist
    cases_to_draw = [c for c in ROUND1_CASES if c in raw_by_case and Path(f"reports/v7/cache/{c}-t32.json").exists()]
    if cases_to_draw:
        tile_w, tile_h = 360, 380
        cols = ["v55", "v7a", "v7b"]
        col_labels = {"v55": "V5.5 (15m)", "v7a": "V7-A Scratch (15m)", "v7b": "V7-B Seed+GPU (15m)"}
        sheet = Image.new("RGB", (tile_w * len(cols), tile_h * len(cases_to_draw)), (12, 16, 20))
        for r_idx, case_id in enumerate(cases_to_draw):
            comp = GpuCompositor(f"reports/v7/cache/{case_id}-t32.json")
            for c_idx, rname in enumerate(cols):
                raw = raw_by_case[case_id].get(rname)
                if raw:
                    ev = raw.get("best") or raw.get("eval") or {}
                    decos = raw.get("decorations") or ev.get("roundedDecorations") or []
                    sub = (
                        f"L={ev.get('layers',0)} cov={float(ev.get('coveredRatio',0))*100:.2f}% "
                        f"vis={ev.get('visibleColorSamples',0)} exp={ev.get('exposedSamples',0)} ln={float(ev.get('lineLength',0)):.1f}"
                    )
                else:
                    decos = []
                    sub = "NO RESULT"
                tile = render_tile(comp, decos, f"{case_id} | {col_labels[rname]}", sub, tile_w, tile_h)
                sheet.paste(tile, (c_idx * tile_w, r_idx * tile_h))
        png_path = Path("reports/v7/compare-15m.png")
        sheet.save(png_path)
        print(f"Wrote {png_path}")

    print(f"Wrote {out_csv} and {gate_out} (expandToSix={expansion['expandToSix']})")
    for cid, gmap in continuation_gates.items():
        print(f"  [15m Gate] {cid}: {gmap}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

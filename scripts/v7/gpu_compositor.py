"""PyTorch CUDA premultiplied RGBA compositor, legacy comparator, containment, and editor bridge client."""
from __future__ import annotations

import base64
import json
import math
import subprocess
from collections import deque
from pathlib import Path
from typing import Any, Sequence

import numpy as np
import torch
import torch.nn.functional as F

MAX_LEAK = 0.0002
MAX_PATCH = 0.04
BLACK_CHROMA_LIMIT = 8
LEAK_CHROMA_LIMIT = 12
LEAK_BRIGHTNESS_PAD = 8
LEAK_MIN_ALPHA = 24
ALPHA_CUTOFF = 1.02 / 255.0


class EditorBridgeClient:
    """Persistent JSON-RPC client talking to scripts/v7/editorBridge.mjs over stdin/stdout."""

    def __init__(self, cwd: str | Path = "."):
        self._proc = subprocess.Popen(
            ["npx", "tsx", "scripts/v7/editorBridge.mjs"],
            cwd=str(cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            shell=True,
            bufsize=1,
        )
        self._req_id = 0

    def call(self, cmd: str, **kwargs: Any) -> dict[str, Any]:
        assert self._proc.stdin is not None and self._proc.stdout is not None
        self._req_id += 1
        req = {"id": self._req_id, "cmd": cmd, **kwargs}
        self._proc.stdin.write(json.dumps(req) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            err = self._proc.stderr.read() if self._proc.stderr else ""
            raise RuntimeError(f"editorBridge exited unexpectedly. stderr={err}")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(f"editorBridge error ({cmd}): {resp.get('error')}")
        return resp["data"]

    def close(self) -> None:
        if self._proc.poll() is None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
            except Exception:
                pass
            self._proc.terminate()
            try:
                self._proc.wait(timeout=5)
            except Exception:
                self._proc.kill()

    def __enter__(self) -> "EditorBridgeClient":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


def round_editor_deco(d: dict[str, Any]) -> dict[str, Any]:
    deg = float(d["rotation"]) % 360.0
    if deg >= 180.0:
        deg -= 360.0
    elif deg < -180.0:
        deg += 360.0
    return {
        "code": d["code"],
        "x": round(float(d["x"]), 3),
        "y": round(float(d["y"]), 3),
        "scaleX": round(float(d["scaleX"]), 4),
        "scaleY": round(float(d["scaleY"]), 4),
        "rotation": round(deg, 3),
    }


def _point_in_polygon(px: float, py: float, poly: Sequence[tuple[float, float]]) -> bool:
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi + 1e-30) + xi):
            inside = not inside
        j = i
    return inside


def _segments_intersect(
    ax: float, ay: float, bx: float, by: float, cx: float, cy: float, dx: float, dy: float
) -> bool:
    def orient(p1x: float, p1y: float, p2x: float, p2y: float, p3x: float, p3y: float) -> float:
        return (p2x - p1x) * (p3y - p1y) - (p2y - p1y) * (p3x - p1x)

    o1 = orient(ax, ay, bx, by, cx, cy)
    o2 = orient(ax, ay, bx, by, dx, dy)
    o3 = orient(cx, cy, dx, dy, ax, ay)
    o4 = orient(cx, cy, dx, dy, bx, by)
    if ((o1 > 0 and o2 < 0) or (o1 < 0 and o2 > 0)) and ((o3 > 0 and o4 < 0) or (o3 < 0 and o4 > 0)):
        return True
    eps = 1e-9
    if abs(o1) <= eps and min(ax, bx) - eps <= cx <= max(ax, bx) + eps and min(ay, by) - eps <= cy <= max(ay, by) + eps:
        return True
    if abs(o2) <= eps and min(ax, bx) - eps <= dx <= max(ax, bx) + eps and min(ay, by) - eps <= dy <= max(ay, by) + eps:
        return True
    if abs(o3) <= eps and min(cx, dx) - eps <= ax <= max(cx, dx) + eps and min(cy, dy) - eps <= ay <= max(cy, dy) + eps:
        return True
    if abs(o4) <= eps and min(cx, dx) - eps <= bx <= max(cx, dx) + eps and min(cy, dy) - eps <= by <= max(cy, dy) + eps:
        return True
    return False


def detect_lines_fast(visible_mask_2d: np.ndarray, zone_2d: np.ndarray, step: float) -> tuple[int, float]:
    """Exact port of detectLines() from src/lib/conversion/black-fill-v2/lineRepair.ts."""
    h, w = visible_mask_2d.shape
    if h < 3 or w < 3:
        return 0, 0.0
    bits = np.zeros((h, w), dtype=np.uint8)
    bits[1 : h - 1, 1 : w - 1] = ((zone_2d[1 : h - 1, 1 : w - 1] == 1) & visible_mask_2d[1 : h - 1, 1 : w - 1]).astype(
        np.uint8
    )
    if not bits.any():
        return 0, 0.0

    flat = bits.ravel()
    dirs = (-w, -w + 1, 1, w + 1, w, w - 1, -1, -w - 1)
    ys, xs = np.nonzero(bits)
    starts = (ys * w + xs).tolist()
    sqrt2 = math.sqrt(2.0)
    line_count = 0
    total_length = 0.0

    for i in starts:
        if flat[i] != 1:
            continue
        cells = [i]
        flat[i] = 2
        idx = 0
        while idx < len(cells):
            j = cells[idx]
            idx += 1
            for d in dirs:
                nj = j + d
                if flat[nj] == 1:
                    flat[nj] = 2
                    cells.append(nj)
        if len(cells) * sqrt2 * step < 0.5:
            continue
        # Zhang-Suen thinning
        spine = list(cells)
        changed = True
        while changed:
            changed = False
            for phase in (0, 1):
                remove = []
                for j in spine:
                    n0 = 1 if flat[j - w] == 2 else 0
                    n1 = 1 if flat[j - w + 1] == 2 else 0
                    n2 = 1 if flat[j + 1] == 2 else 0
                    n3 = 1 if flat[j + w + 1] == 2 else 0
                    n4 = 1 if flat[j + w] == 2 else 0
                    n5 = 1 if flat[j + w - 1] == 2 else 0
                    n6 = 1 if flat[j - 1] == 2 else 0
                    n7 = 1 if flat[j - w - 1] == 2 else 0
                    cnt = n0 + n1 + n2 + n3 + n4 + n5 + n6 + n7
                    if cnt < 2 or cnt > 6:
                        continue
                    trans = (
                        (n0 and not n1)
                        + (n1 and not n2)
                        + (n2 and not n3)
                        + (n3 and not n4)
                        + (n4 and not n5)
                        + (n5 and not n6)
                        + (n6 and not n7)
                        + (n7 and not n0)
                    )
                    if trans != 1:
                        continue
                    if phase:
                        if n0 * n6 * (n2 + n4):
                            continue
                    else:
                        if n2 * n4 * (n0 + n6):
                            continue
                    remove.append(j)
                if remove:
                    changed = True
                    for j in remove:
                        flat[j] = 0
                    spine = [j for j in spine if flat[j]]
        length = 0.0
        for j in spine:
            if flat[j + 1]:
                length += 1.0
            if flat[j + w]:
                length += 1.0
            else:
                if not flat[j - 1] and flat[j + w - 1]:
                    length += sqrt2
                if not flat[j + 1] and flat[j + w + 1]:
                    length += sqrt2
        if length * step >= 0.5 and length * length >= 2.0 * len(cells):
            line_count += 1
            total_length += length * step
    return line_count, total_length


def largest_leak_area_fast(leak_mask_2d: np.ndarray, step: float) -> float:
    if not leak_mask_2d.any():
        return 0.0
    h, w = leak_mask_2d.shape
    visited = leak_mask_2d.astype(np.uint8).copy()
    ys, xs = np.nonzero(visited)
    best = 0
    for sy, sx in zip(ys.tolist(), xs.tolist()):
        if not visited[sy, sx]:
            continue
        q = deque([(sy, sx)])
        visited[sy, sx] = 0
        cnt = 0
        while q:
            y, x = q.popleft()
            cnt += 1
            for dy in (-1, 0, 1):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                for dx in (-1, 0, 1):
                    nx = x + dx
                    if 0 <= nx < w and visited[ny, nx]:
                        visited[ny, nx] = 0
                        q.append((ny, nx))
        if cnt > best:
            best = cnt
    return best * step * step


def compute_map_elites_descriptors(solid_mask_2d: np.ndarray, zone_2d: np.ndarray, edge_mask_2d: np.ndarray, step: float) -> tuple[float, float]:
    """Compute (edge_coverage, max_contiguous_gap_length) for MAP-Elites binning."""
    edge_total = int(edge_mask_2d.sum())
    edge_cov = float((solid_mask_2d & edge_mask_2d).sum()) / max(1, edge_total)
    uncovered_edge = edge_mask_2d & (~solid_mask_2d)
    if not uncovered_edge.any():
        return edge_cov, 0.0
    h, w = uncovered_edge.shape
    vis = uncovered_edge.astype(np.uint8).copy()
    ys, xs = np.nonzero(vis)
    max_run = 0
    for sy, sx in zip(ys.tolist(), xs.tolist()):
        if not vis[sy, sx]:
            continue
        q = deque([(sy, sx)])
        vis[sy, sx] = 0
        cnt = 0
        while q:
            y, x = q.popleft()
            cnt += 1
            for dy in (-1, 0, 1):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                for dx in (-1, 0, 1):
                    nx = x + dx
                    if 0 <= nx < w and vis[ny, nx]:
                        vis[ny, nx] = 0
                        q.append((ny, nx))
        if cnt > max_run:
            max_run = cnt
    return edge_cov, max_run * step


class GpuCompositor:
    """CUDA premultiplied RGBA compositor + legacy straight-RGBA comparator + differentiable loss."""

    def __init__(self, bundle_path: str | Path, device: str | None = None):
        self.device = torch.device(device or ("cuda" if torch.cuda.is_available() else "cpu"))
        data = json.loads(Path(bundle_path).read_text(encoding="utf-8"))
        self.case_id: str = data["caseId"]
        self.threshold: int = int(data["blackThreshold"])
        self.min_scale: float = float(data["minScale"])
        self.max_scale: float = float(data["maxScale"])
        self.range_limit: float = float(data["range"])
        self.extent: float = float(data["extent"])
        self.focus: tuple[float, float] = (float(data["focus"]["x"]), float(data["focus"]["y"]))
        self.radius: float = float(data["radius"])
        self.polygon: list[tuple[float, float]] = [(float(p["x"]), float(p["y"])) for p in data["polygon"]]
        self.dump: list[tuple[float, float]] = [(float(p["x"]), float(p["y"])) for p in data["dump"]]

        g = data["grid"]
        self.gx: float = float(g["x"])
        self.gy: float = float(g["y"])
        self.step: float = float(g["step"])
        self.width: int = int(g["width"])
        self.height: int = int(g["height"])
        self.total: int = int(g["total"])

        zone_np = np.frombuffer(base64.b64decode(g["zoneB64"]), dtype=np.uint8).reshape(self.height, self.width).copy()
        self.zone_np = zone_np
        self.zone_t = torch.from_numpy(zone_np).to(self.device)
        self.target_mask_t = self.zone_t == 1
        self.outside_mask_t = self.zone_t == 0

        # Perimeter / edge mask (target pixels adjacent to zone == 0) for MAP-Elites
        pad_z = np.pad(zone_np, 1, constant_values=0)
        adj_out = (
            (pad_z[:-2, 1:-1] == 0)
            | (pad_z[2:, 1:-1] == 0)
            | (pad_z[1:-1, :-2] == 0)
            | (pad_z[1:-1, 2:] == 0)
        )
        self.edge_mask_np = (zone_np == 1) & adj_out

        # Pixel center world coordinates
        ys = torch.arange(self.height, device=self.device, dtype=torch.float32)
        xs = torch.arange(self.width, device=self.device, dtype=torch.float32)
        yy, xx = torch.meshgrid(ys, xs, indexing="ij")
        self.world_x = self.gx + (xx + 0.5) * self.step  # [H, W]
        self.world_y = self.gy + (yy + 0.5) * self.step  # [H, W]

        # Backdrop premultiplied RGBA (byte scale 0..255) & legacy contrast
        if data["backdropRgbaB64"]:
            bg_np = np.frombuffer(base64.b64decode(data["backdropRgbaB64"]), dtype=np.float32).reshape(
                self.height, self.width, 4
            ).copy()
            self.bg_t: torch.Tensor | None = torch.from_numpy(bg_np).permute(2, 0, 1).to(self.device)  # [4, H, W]
        else:
            self.bg_t = None

        if data["contrastB64"]:
            c_np = np.frombuffer(base64.b64decode(data["contrastB64"]), dtype=np.float32).reshape(
                self.height, self.width
            ).copy()
            self.contrast_t = torch.from_numpy(c_np).to(self.device)
        else:
            self.contrast_t = torch.zeros((self.height, self.width), device=self.device, dtype=torch.float32)

        # Materials & padded GPU textures
        self.materials: list[dict[str, Any]] = data["materials"]
        self.code_to_idx: dict[str, int] = {m["code"]: idx for idx, m in enumerate(self.materials)}
        self.primary_indices: list[int] = [idx for idx, m in enumerate(self.materials) if m.get("inPrimaryPool")]
        self.rim_indices: list[int] = [idx for idx, m in enumerate(self.materials) if m.get("inRimPool")]
        self.side: int = max(max(int(m["width"]), int(m["height"])) for m in self.materials) + 2

        num_m = len(self.materials)
        pm_tex = torch.zeros((num_m, 4, self.side, self.side), device=self.device, dtype=torch.float32)
        straight_tex = torch.zeros((num_m, 4, self.side, self.side), device=self.device, dtype=torch.float32)
        ox_list = []
        oy_list = []
        hull_list = []
        for idx, m in enumerate(self.materials):
            mh, mw = int(m["height"]), int(m["width"])
            rgba = np.frombuffer(base64.b64decode(m["rgbaB64"]), dtype=np.uint8).reshape(mh, mw, 4).copy()
            rgba_t = torch.from_numpy(rgba).to(self.device, dtype=torch.float32).permute(2, 0, 1)  # [4, mh, mw]
            a_norm = rgba_t[3:4] / 255.0
            pm_tex[idx, :3, :mh, :mw] = rgba_t[:3] * a_norm  # premultiplied RGB in [0..255]
            pm_tex[idx, 3:4, :mh, :mw] = a_norm  # alpha in [0..1]
            straight_tex[idx, :3, :mh, :mw] = rgba_t[:3] / 255.0
            straight_tex[idx, 3:4, :mh, :mw] = a_norm
            ox_list.append(float(m["originX"]))
            oy_list.append(float(m["originY"]))
            pts = [(float(v["x"]), float(v["y"])) for v in m["hull"]]
            hull_list.append(pts)

        self.pm_tex = pm_tex
        self.straight_tex = straight_tex
        self.ox_t = torch.tensor(ox_list, device=self.device, dtype=torch.float32)
        self.oy_t = torch.tensor(oy_list, device=self.device, dtype=torch.float32)
        self.hulls = hull_list

        # Precompute polygon edges with bboxes for fast containment checks
        self.poly_edges: list[tuple[float, float, float, float, float, float, float, float]] = []
        n_poly = len(self.polygon)
        for i in range(n_poly):
            ax, ay = self.polygon[i]
            bx, by = self.polygon[(i + 1) % n_poly]
            self.poly_edges.append((ax, ay, bx, by, min(ax, bx), max(ax, bx), min(ay, by), max(ay, by)))

        # Lazy 4x signed distance field (built on first call to build_sdf)
        self._sdf: torch.Tensor | None = None

    def get_sdf(self) -> torch.Tensor:
        if self._sdf is not None:
            return self._sdf
        poly = torch.tensor(self.polygon, device=self.device, dtype=torch.float32)
        a = poly[None]
        b = a.roll(1, 1)
        d = b - a
        h, w = self.height * 4, self.width * 4
        ys = torch.arange(h, device=self.device, dtype=torch.float32)
        xs = torch.arange(w, device=self.device, dtype=torch.float32)
        yy, xx = torch.meshgrid(ys, xs, indexing="ij")
        xy = torch.stack([xx, yy], -1).reshape(-1, 2)
        origin = torch.tensor([self.gx, self.gy], device=self.device, dtype=torch.float32)
        d_sq = d.square().sum(-1).clamp_min(1e-9)
        chunks = []
        for chunk in xy.split(4096):
            q = (chunk[:, None] + 0.5) * (self.step / 4.0) + origin
            u = q - a
            t = ((u * d).sum(-1) / d_sq).clamp(0.0, 1.0)
            dist = (u - t[..., None] * d).square().sum(-1).amin(-1).sqrt()
            crossing = ((a[:, :, 1] > q[:, :, 1]) != (b[:, :, 1] > q[:, :, 1])) & (
                u[:, :, 0] < d[:, :, 0] * u[:, :, 1] / (d[:, :, 1] + 1e-10)
            )
            chunks.append(dist * (1.0 - 2.0 * (crossing.sum(-1) % 2)))
        self._sdf = torch.cat(chunks).reshape(1, 1, h, w)
        return self._sdf

    def is_layer_contained(self, d: dict[str, Any]) -> bool:
        idx = self.code_to_idx.get(d["code"])
        if idx is None:
            return False
        sx = float(d["scaleX"])
        sy = float(d["scaleY"])
        ax, ay = abs(sx), abs(sy)
        if not (self.min_scale <= min(ax, ay) and max(ax, ay) <= self.max_scale and ax <= 5.0 * ay and ay <= 5.0 * ax):
            return False
        px, py = float(d["x"]), float(d["y"])
        if math.hypot(px, py) > self.range_limit:
            return False
        rad = math.radians(float(d["rotation"]))
        c, s = math.cos(rad), math.sin(rad)
        hull = self.hulls[idx]
        world_pts = [(px + c * sx * hx - s * sy * hy, py + s * sx * hx + c * sy * hy) for hx, hy in hull]
        for wx, wy in world_pts:
            if not _point_in_polygon(wx, wy, self.polygon):
                return False
        nh = len(world_pts)
        for i in range(nh):
            x1, y1 = world_pts[i]
            x2, y2 = world_pts[(i + 1) % nh]
            min_x, max_x = (x1, x2) if x1 < x2 else (x2, x1)
            min_y, max_y = (y1, y2) if y1 < y2 else (y2, y1)
            for ex1, ey1, ex2, ey2, emin_x, emax_x, emin_y, emax_y in self.poly_edges:
                if max_x < emin_x or min_x > emax_x or max_y < emin_y or min_y > emax_y:
                    continue
                if _segments_intersect(x1, y1, x2, y2, ex1, ey1, ex2, ey2):
                    return False
        return True

    @torch.no_grad()
    def _sample_layers_gpu(
        self, decos: Sequence[dict[str, Any]], use_premul: bool
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """Sample all layers on GPU. Returns (pm_rgb [N, 3, H, W], alpha [N, H, W])."""
        n = len(decos)
        ids = torch.tensor([self.code_to_idx[d["code"]] for d in decos], device=self.device, dtype=torch.long)
        px = torch.tensor([d["x"] for d in decos], device=self.device, dtype=torch.float32)[:, None, None]
        py = torch.tensor([d["y"] for d in decos], device=self.device, dtype=torch.float32)[:, None, None]
        sx = torch.tensor([d["scaleX"] for d in decos], device=self.device, dtype=torch.float32)[:, None, None]
        sy = torch.tensor([d["scaleY"] for d in decos], device=self.device, dtype=torch.float32)[:, None, None]
        rad = torch.tensor([math.radians(d["rotation"]) for d in decos], device=self.device, dtype=torch.float32)[
            :, None, None
        ]
        c, s = rad.cos(), rad.sin()
        dx = self.world_x[None] - px
        dy = self.world_y[None] - py
        ox = self.ox_t[ids][:, None, None]
        oy = self.oy_t[ids][:, None, None]
        u = (dx * c + dy * s) / sx - ox
        v = (dy * c - dx * s) / sy - oy
        inv_half = 2.0 / self.side
        grid = torch.stack([u * inv_half - 1.0, v * inv_half - 1.0], dim=-1)  # [N, H, W, 2]
        tex = self.pm_tex[ids] if use_premul else self.straight_tex[ids]
        sampled = F.grid_sample(tex, grid, mode="bilinear", padding_mode="zeros", align_corners=False)  # [N, 4, H, W]
        alpha = sampled[:, 3]
        if use_premul:
            valid = alpha > ALPHA_CUTOFF
            alpha = torch.where(valid, alpha, torch.zeros_like(alpha))
            pm_rgb = torch.where(valid[:, None], sampled[:, :3], torch.zeros_like(sampled[:, :3]))
            return pm_rgb, alpha
        return sampled[:, :3] * 255.0, alpha

    @torch.no_grad()
    def evaluate_premul_gpu(
        self, raw_decos: Sequence[dict[str, Any]], compute_descriptors: bool = False, compute_lines: bool = True
    ) -> dict[str, Any]:
        """V7 premultiplied RGBA GPU evaluator matching editor compositor.ts + qualityValidator.ts."""
        if not raw_decos:
            return {
                "legal": False,
                "failureReason": "empty",
                "layers": 0,
                "coveredRatio": 0.0,
                "leakRatio": 0.0,
                "leakSamples": 0,
                "spillSamples": 0,
                "largestLeakArea": 0.0,
                "visibleColorSamples": 0,
                "exposedSamples": 0,
                "lineCount": 0,
                "lineLength": 0.0,
            }
        over_limit = len(raw_decos) > 40
        rounded = [round_editor_deco(d) for d in raw_decos]
        all_contained = all(self.is_layer_contained(d) for d in rounded)

        # Sample layers (editor order: index 0 is topmost; compositor draws bottom-to-top)
        pm_rgb, alpha = self._sample_layers_gpu(rounded, use_premul=True)

        # Exact bottom-to-top source-over with per-layer JS Math.round (floor(x + 0.5))
        # matching src/lib/conversion/black-fill-v2/compositor.ts
        straight_rgb = torch.zeros((3, self.height, self.width), device=self.device, dtype=torch.float32)
        a_byte = torch.zeros((self.height, self.width), device=self.device, dtype=torch.float32)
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

        # Foreground-only metrics (never count backdrop black as fill coverage!)
        spill_samples = int(((self.outside_mask_t) & (a_byte >= 8)).sum().item())
        hi = straight_rgb.amax(dim=0)
        lo = straight_rgb.amin(dim=0)
        chroma = hi - lo

        solid_t = self.target_mask_t & (a_byte >= 245) & (hi <= self.threshold) & (chroma <= BLACK_CHROMA_LIMIT)
        leak_t = self.target_mask_t & (a_byte >= LEAK_MIN_ALPHA) & ((hi > self.threshold + LEAK_BRIGHTNESS_PAD) | (chroma > LEAK_CHROMA_LIMIT))

        covered = int(solid_t.sum().item())
        leak_samples = int(leak_t.sum().item())
        covered_ratio = covered / max(1, self.total)
        leak_ratio = leak_samples / max(1, self.total)
        largest_leak = largest_leak_area_fast(leak_t.cpu().numpy(), self.step) if leak_samples > 0 else 0.0

        # Backdrop-composited visible color & exposure (exact visibleFlags formula with JS Math.round)
        opacity = a_byte / 255.0
        remain = 1.0 - opacity
        fg_pm = torch.floor(straight_rgb * opacity[None] + 0.5)
        if self.bg_t is not None:
            comp_bg = torch.floor(straight_rgb * opacity[None] + self.bg_t[:3] * remain[None] + 0.5)
        else:
            comp_bg = fg_pm
        c_hi = comp_bg.amax(dim=0)
        c_lo = comp_bg.amin(dim=0)
        vis_t = self.target_mask_t & ((c_hi > self.threshold) | ((c_hi - c_lo) > BLACK_CHROMA_LIMIT))

        if self.bg_t is not None:
            f_hi = fg_pm.amax(dim=0)
            f_lo = fg_pm.amin(dim=0)
            intrinsic = (f_hi > self.threshold) | ((f_hi - f_lo) > BLACK_CHROMA_LIMIT)
            bg_contrib = (comp_bg - fg_pm).amax(dim=0) > self.threshold
            exp_t = vis_t & ((~intrinsic) | bg_contrib)
            exposed_samples = int(exp_t.sum().item())
        else:
            exposed_samples = 0

        visible_samples = int(vis_t.sum().item())

        failure_reason = None
        if over_limit:
            failure_reason = "over_limit"
        elif not all_contained:
            failure_reason = "not_contained"
        elif spill_samples > 0:
            failure_reason = "spill"
        elif leak_ratio > MAX_LEAK:
            failure_reason = "leak_ratio"
        elif largest_leak >= MAX_PATCH:
            failure_reason = "leak_patch"
        elif covered == 0:
            failure_reason = "zero_coverage"

        line_count, line_length = (
            detect_lines_fast(vis_t.cpu().numpy(), self.zone_np, self.step)
            if (compute_lines and failure_reason is None and visible_samples > 0)
            else (0, 0.0)
        )

        res: dict[str, Any] = {
            "legal": failure_reason is None,
            "failureReason": failure_reason,
            "layers": len(rounded),
            "coveredRatio": covered_ratio,
            "leakRatio": leak_ratio,
            "leakSamples": leak_samples,
            "spillSamples": spill_samples,
            "largestLeakArea": largest_leak,
            "visibleColorSamples": visible_samples,
            "exposedSamples": exposed_samples,
            "lineCount": line_count,
            "lineLength": line_length,
        }
        if compute_descriptors:
            edge_cov, max_gap = compute_map_elites_descriptors(solid_t.cpu().numpy(), self.zone_np, self.edge_mask_np, self.step)
            res["edgeCoverage"] = edge_cov
            res["maxGapLength"] = max_gap
        return res

    @torch.no_grad()
    def get_frontier_points(self, raw_decos: Sequence[dict[str, Any]]) -> dict[str, Any]:
        """Return world coordinates of solid-black/dump frontier anchors, uncovered target, and exposed backdrop."""
        if raw_decos:
            rounded = [round_editor_deco(d) for d in raw_decos]
            pm_rgb, alpha = self._sample_layers_gpu(rounded, use_premul=True)
            straight_rgb = torch.zeros((3, self.height, self.width), device=self.device, dtype=torch.float32)
            a_byte = torch.zeros((self.height, self.width), device=self.device, dtype=torch.float32)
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
            hi = straight_rgb.amax(dim=0)
            lo = straight_rgb.amin(dim=0)
            solid_t = self.target_mask_t & (a_byte >= 245) & (hi <= self.threshold) & ((hi - lo) <= BLACK_CHROMA_LIMIT)
        else:
            solid_t = torch.zeros((self.height, self.width), device=self.device, dtype=torch.bool)

        covered = int(solid_t.sum().item())
        covered_ratio = covered / max(1, self.total)
        uncovered_t = self.target_mask_t & (~solid_t)
        base_anchor_np = (solid_t | (self.zone_t == 2)).cpu().numpy()

        from scipy.ndimage import distance_transform_edt

        edt = distance_transform_edt(base_anchor_np).astype(np.float32) * float(self.step)
        max_r = float(edt.max()) if edt.size > 0 else 0.0
        if max_r > 0.0:
            peak_flat = int(edt.argmax())
            py_i, px_i = divmod(peak_flat, self.width)
            peak_xy = np.array([self.gx + (px_i + 0.5) * self.step, self.gy + (py_i + 0.5) * self.step], dtype=np.float32)
            interior_mask = edt >= max(self.step * 0.5, 0.35 * max_r)
            ys_a, xs_a = np.nonzero(interior_mask)
            anchor_xy = np.stack(
                [self.gx + (xs_a.astype(np.float32) + 0.5) * self.step, self.gy + (ys_a.astype(np.float32) + 0.5) * self.step],
                axis=-1,
            )
            anchor_r = edt[ys_a, xs_a]
        else:
            peak_xy = np.array([self.focus[0], self.focus[1]], dtype=np.float32)
            anchor_xy = peak_xy[None, :]
            anchor_r = np.array([self.radius], dtype=np.float32)

        def _coords(mask_t: torch.Tensor) -> np.ndarray:
            ys, xs = torch.nonzero(mask_t, as_tuple=True)
            if ys.numel() == 0:
                return np.empty((0, 2), dtype=np.float32)
            wx = self.gx + (xs.float() + 0.5) * self.step
            wy = self.gy + (ys.float() + 0.5) * self.step
            return torch.stack([wx, wy], dim=-1).cpu().numpy()

        if self.bg_t is not None:
            exposed_t = uncovered_t & (self.bg_t[:3].amax(dim=0) > self.threshold)
            exposed_xy = _coords(exposed_t)
        else:
            exposed_xy = np.empty((0, 2), dtype=np.float32)

        return {
            "anchor_xy": anchor_xy,
            "anchor_r": anchor_r,
            "peak_xy": peak_xy,
            "peak_r": max_r,
            "uncovered_xy": _coords(uncovered_t),
            "exposed_xy": exposed_xy,
            "covered_ratio": covered_ratio,
        }

    @torch.no_grad()
    def evaluate_legacy_gpu(self, raw_decos: Sequence[dict[str, Any]]) -> dict[str, Any]:
        """Legacy optimizeBlackBoundary.py-style straight-RGBA + contrast*through estimator for Stage 0 comparison."""
        if not raw_decos:
            return {
                "legal": False,
                "failureReason": "empty",
                "layers": 0,
                "coveredRatio": 0.0,
                "leakRatio": 0.0,
                "leakSamples": 0,
                "spillSamples": 0,
                "largestLeakArea": 0.0,
                "visibleColorSamples": 0,
                "exposedSamples": 0,
                "lineCount": 0,
                "lineLength": 0.0,
            }
        over_limit = len(raw_decos) > 40
        rounded = [round_editor_deco(d) for d in raw_decos]
        all_contained = all(self.is_layer_contained(d) for d in rounded)

        rgb, alpha = self._sample_layers_gpu(rounded, use_premul=False)
        through = torch.cumprod(1.0 - alpha, dim=0)
        weights = alpha * torch.cat([torch.ones_like(through[:1]), through[:-1]], dim=0)
        comp_rgb = (weights[:, None] * rgb).sum(dim=0)
        comp_a = 1.0 - through[-1]

        spill_samples = int((self.outside_mask_t & (comp_a >= 8.0 / 255.0)).sum().item())
        hi = comp_rgb.amax(dim=0)
        lo = comp_rgb.amin(dim=0)
        chroma = hi - lo
        solid_t = self.target_mask_t & (comp_a >= 245.0 / 255.0) & (hi <= self.threshold) & (chroma <= 12.0)
        leak_t = self.target_mask_t & (comp_a >= 100.0 / 255.0) & ((hi > self.threshold + 16.0) | (chroma > 18.0))
        covered = int(solid_t.sum().item())
        leak_samples = int(leak_t.sum().item())
        covered_ratio = covered / max(1, self.total)
        leak_ratio = leak_samples / max(1, self.total)
        # Old contrast*through approximation (no real backdropRgba, no detectLines)
        exposed_est = int((self.target_mask_t & (self.contrast_t * through[-1] > 0.04)).sum().item())

        failure_reason = None
        if over_limit:
            failure_reason = "over_limit"
        elif not all_contained:
            failure_reason = "not_contained"
        elif spill_samples > 0:
            failure_reason = "spill"
        elif leak_ratio > 0.005:
            failure_reason = "leak_ratio"
        elif covered == 0:
            failure_reason = "zero_coverage"

        return {
            "legal": failure_reason is None,
            "failureReason": failure_reason,
            "layers": len(rounded),
            "coveredRatio": covered_ratio,
            "leakRatio": leak_ratio,
            "leakSamples": leak_samples,
            "spillSamples": spill_samples,
            "largestLeakArea": 0.0,
            "visibleColorSamples": leak_samples + exposed_est,
            "exposedSamples": exposed_est,
            "lineCount": 0,
            "lineLength": 0.0,
        }

    def differentiable_loss(
        self,
        pose: torch.Tensor,
        sprite_ids: torch.Tensor,
        hull_x: torch.Tensor,
        hull_y: torch.Tensor,
        step_frac: float,
        stride: int = 1,
    ) -> torch.Tensor:
        """Differentiable premultiplied RGBA + real backdrop + SDF containment loss for CUDA Adam."""
        wx = self.world_x[::stride, ::stride]
        wy = self.world_y[::stride, ::stride]
        target = self.target_mask_t[::stride, ::stride]
        bg = self.bg_t[:, ::stride, ::stride] if self.bg_t is not None else None

        px, py, sx, sy, angle = pose[:, :, None, None].unbind(1)
        c, s = angle.cos(), angle.sin()
        ox = self.ox_t[sprite_ids][:, None, None]
        oy = self.oy_t[sprite_ids][:, None, None]
        u = ((wx[None] - px) * c + (wy[None] - py) * s) / sx - ox
        v = ((wy[None] - py) * c - (wx[None] - px) * s) / sy - oy
        inv_half = 2.0 / self.side
        grid = torch.stack([u * inv_half - 1.0, v * inv_half - 1.0], dim=-1)
        sampled = F.grid_sample(self.pm_tex[sprite_ids], grid, mode="bilinear", padding_mode="zeros", align_corners=False)

        pm_rgb = sampled[:, :3] / 255.0  # [N, 3, H, W]
        alpha = sampled[:, 3]  # [N, H, W]
        through = torch.cumprod(1.0 - alpha, dim=0)
        through_before = torch.cat([torch.ones_like(through[:1]), through[:-1]], dim=0)
        comp_pm = (through_before[:, None] * pm_rgb).sum(dim=0)  # [3, H, W]
        comp_a = 1.0 - through[-1]  # [H, W]

        # Foreground black coverage loss (separate from backdrop)
        sharp = 24.0 + 55.0 * step_frac
        missing = torch.sigmoid((through[-1] - 0.04) * sharp)
        fg_hi = comp_pm.amax(dim=0)
        fg_lo = comp_pm.amin(dim=0)
        thresh_n = self.threshold / 255.0
        fg_color = F.relu(fg_hi - thresh_n * comp_a) + F.relu(fg_hi - fg_lo - (BLACK_CHROMA_LIMIT / 255.0) * comp_a)

        # Real backdrop visible color loss
        if bg is not None:
            comp_bg = comp_pm + (bg[:3] / 255.0) * through[-1][None]
            bg_hi = comp_bg.amax(dim=0)
            bg_lo = comp_bg.amin(dim=0)
            vis_err = F.relu(bg_hi - thresh_n) + F.relu(bg_hi - bg_lo - BLACK_CHROMA_LIMIT / 255.0)
            bg_loss = vis_err.square()
        else:
            bg_loss = torch.zeros_like(missing)

        loss = (
            (missing + 0.30 * through[-1] + (35.0 + 165.0 * step_frac) * fg_color + 180.0 * bg_loss) * target
        ).sum()

        # SDF containment penalty on hull vertices
        sdf = self.get_sdf()
        origin = torch.tensor([self.gx, self.gy], device=self.device, dtype=torch.float32)
        span = torch.tensor([self.width * self.step, self.height * self.step], device=self.device, dtype=torch.float32)
        hx = pose[:, 0:1] + hull_x * pose[:, 2:3] * pose[:, 4:5].cos() - hull_y * pose[:, 3:4] * pose[:, 4:5].sin()
        hy = pose[:, 1:2] + hull_x * pose[:, 2:3] * pose[:, 4:5].sin() + hull_y * pose[:, 3:4] * pose[:, 4:5].cos()
        loc = (torch.stack([hx, hy], dim=-1) - origin) / span * 2.0 - 1.0
        dist = F.grid_sample(sdf, loc[None], mode="bilinear", padding_mode="border", align_corners=False)
        outside = F.relu(dist / self.step + 0.025)
        loss = loss + (15.0 + 95.0 * step_frac) * outside.square().sum()

        # Scale & aspect ratio bounds penalty (min_scale..max_scale, aspect <= 5)
        abs_s = pose[:, 2:4].abs().clamp_min(1e-4)
        aspect_over = F.relu(abs_s.log().diff(dim=1).abs() - math.log(5.0))
        scale_over = F.relu(self.min_scale - abs_s) + F.relu(abs_s - self.max_scale)
        loss = loss + 40.0 * aspect_over.square().sum() + 60.0 * scale_over.square().sum()
        return loss

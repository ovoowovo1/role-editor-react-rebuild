"""CUDA experiment: simultaneous position, scale and angle updates.
Proposals must be projected and checked by the editor before use."""
from pathlib import Path
import json
import math
import time
import torch
import torch.nn.functional as F

root = Path("reports/black-fill-visuals")
source = json.loads((root / "gradient-input.json").read_text(encoding="utf-8-sig"))
device = "cuda" if torch.cuda.is_available() else "cpu"

def tensor(a):
    return torch.tensor(a, device=device, dtype=torch.float32)

def solve(case):
    start = time.perf_counter()
    grid, layers = case["grid"], case["layers"]
    n = len(layers)
    z = tensor(grid["zone"]).reshape(grid["height"], grid["width"])
    y, x = torch.meshgrid(torch.arange(z.shape[0], device=device),
                          torch.arange(z.shape[1], device=device), indexing="ij")
    x = grid["x"] + (x + 0.5)*grid["step"]
    y = grid["y"] + (y + 0.5)*grid["step"]
    sprites = [source["sprites"][a["code"]] for a in layers]
    side = max(max(m["width"], m["height"]) for m in sprites)+2
    image = torch.zeros(n, 4, side, side, device=device)
    for k, m in enumerate(sprites):
        h, w = m["height"], m["width"]
        image[k, :, :h, :w] = tensor(m["rgba"]).reshape(h, w, 4).permute(2, 0, 1)/255
    ox, oy = [tensor([m[key] for m in sprites])[:, None, None] for key in ("originX", "originY")]
    initial = tensor([[a["x"], a["y"], a["scaleX"], a["scaleY"], math.radians(a["rotation"])] for a in layers])
    offset = torch.zeros_like(initial, requires_grad=True)
    optimizer = torch.optim.Adam([offset], lr=0.075)
    units = tensor([grid["step"],grid["step"],0.04,0.04,0.03]).expand_as(initial).clone()
    units[:,2:4] *= initial[:,2:4]
    history = []
    for step in range(101):
        optimizer.zero_grad()
        pose = initial + units*offset
        px, py, sx, sy, angle = pose[:, :, None, None].unbind(1)
        c, s = angle.cos(), angle.sin()
        u = ((x-px)*c + (y-py)*s)/sx - ox
        v = ((y-py)*c - (x-px)*s)/sy - oy
        pixels = F.grid_sample(image, torch.stack([u,v],-1)*(2/side)-1, align_corners=False)
        # The editor serializes layers top first.
        alpha = pixels[:,3]
        through = (1-alpha).cumprod(0)
        weights = alpha * torch.cat([torch.ones_like(through[:1]), through[:-1]])
        rgb = (weights[:,None] * pixels[:,:3]).sum(0)
        high = rgb.amax(0)
        color = F.relu(high-0.11) + F.relu(high-rgb.amin(0)-0.04)
        missing = torch.sigmoid((through[-1]-0.041)*65)
        loss = ((missing+0.25*through[-1]+150*color)*(z==1)).mean()
        loss += 60*((1-through[-1])*(z==0)).mean() + 0.00005*offset.square().mean()
        if step and step%10==0:
            history.append(pose.detach().tolist())
        loss.backward()
        optimizer.step()
    return dict(seconds=time.perf_counter()-start, history=history)

results = {name:solve(case) for name,case in source["cases"].items()}
(root / "gradient-output.json").write_text(json.dumps(results))
print(device, {k:round(v["seconds"],2) for k,v in results.items()})

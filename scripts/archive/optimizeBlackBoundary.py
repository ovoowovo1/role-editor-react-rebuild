"""CUDA experiment: simultaneous position, scale and angle updates.
Proposals must be projected and checked by the editor before use."""
from pathlib import Path
import json
import math
import time
import sys
import torch
import torch.nn.functional as F

multi = "--multi" in sys.argv
root = Path("reports/black-fill-visuals") / ("V42" if multi else "V41")
seed, target = sys.argv[1:3]
source = json.loads((root / (seed+"-input.json")).read_text(encoding="utf-8-sig"))
device = "cuda" if torch.cuda.is_available() else "cpu"

def tensor(a):
    return torch.tensor(a, device=device, dtype=torch.float32)

def distance_field(case):
    # Rasterize signed clearance at 4x resolution. Gradients of this field
    # guide the sprite hull, including texels that have very little alpha.
    g = case["grid"]
    poly = tensor([[p["x"],p["y"]] for p in case["polygon"]])
    a = poly[None]
    b = a.roll(1,1)
    d = b-a
    h, w = g['height']*4, g['width']*4
    y,x = torch.meshgrid(torch.arange(h,device=device),torch.arange(w,device=device),indexing='ij')
    xy = torch.stack([x,y],-1).reshape(-1,2)
    field = []
    for chunk in xy.split(2048):
        q = (chunk[:,None]+0.5)*g["step"]/4 + tensor([g["x"],g["y"]])
        u = q-a
        t = ((u*d).sum(-1)/d.square().sum(-1).clamp_min(1e-9)).clamp(0,1)
        dist = (u-t[...,None]*d).square().sum(-1).amin(-1).sqrt()
        crossing = ((a[:,:,1]>q[:,:,1])!=(b[:,:,1]>q[:,:,1])) & (u[:,:,0]<d[:,:,0]*u[:,:,1]/(d[:,:,1]+1e-10))
        field.append(dist*(1-2*(crossing.sum(-1)%2)))
    return torch.cat(field).reshape(1,1,h,w)

def solve(case, field, trial=0):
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
    boundary = []
    for m in sprites:
        points = tensor([[v['x'],v['y']] for v in m['hull']])
        boundary.append(torch.cat([points.lerp(points.roll(1,0),i/8) for i in range(8)]))
    hull = torch.nn.utils.rnn.pad_sequence(boundary,batch_first=True)
    hx,hy = hull.unbind(-1)
    span = tensor([grid["width"],grid["height"]])*grid["step"]
    origin = tensor([grid["x"],grid["y"]])
    contrast = tensor(grid["contrast"]).reshape_as(z) if 'contrast' in grid else torch.zeros_like(z)
    offset = torch.zeros_like(initial, requires_grad=True)
    optimizer = torch.optim.Adam([offset], lr=0.19)
    units = tensor([grid["step"],grid["step"],0.04,0.04,0.03]).expand_as(initial).clone()
    units[:,2:4] *= initial[:,2:4]
    if multi:
        # Disturb the outer strokes more than the closing core.
        strength = (0.1 + 0.25*(trial % 5)) if target=='v5joint' else 0.35 + 0.55*(trial % 5)
        with torch.no_grad():
            offset.normal_(std=strength)
            offset[:n//3] *= 0.13
        edge = F.interpolate(field, size=z.shape, mode="bilinear", align_corners=False)[0,0]
        priority = 1 + (1+trial%4) * torch.exp(-edge.abs()/0.85)
        initial_grid = x, y, contrast, z, priority
    else:
        priority = 1
    history = []
    steps = 260 if multi else 500
    for step in range(steps+1):
        if multi and step in (0, 160):
            stride = 2 if step < 160 else 1
            x, y, contrast, z, priority = (q[::stride, ::stride] for q in initial_grid)
        optimizer.param_groups[0]['lr'] = 0.006+0.184*(1-step/(steps+1))**1.25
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
        color = F.relu(high-0.125) + F.relu(high-rgb.amin(0)-0.048)
        sharp = 24 + 55*step/steps
        missing = torch.sigmoid((through[-1]-0.045)*sharp)
        exposure = F.relu(contrast*through[-1]-0.04)
        loss = (((missing+0.32*through[-1])*priority+(30+180*step/steps)*color+100*exposure.square())*(z==1)).sum()
        X = px[:,0]+hx*sx[:,0]*c[:,0]-hy*sy[:,0]*s[:,0]
        Y = py[:,0]+hx*sx[:,0]*s[:,0]+hy*sy[:,0]*c[:,0]
        loc = (torch.stack([X,Y],-1)-origin)/span*2-1
        dist = F.grid_sample(field,loc[None],padding_mode='border',align_corners=False)
        outside = F.relu(dist/grid["step"]+0.02)
        loss += (10+90*step/steps)*outside.square().sum()
        loss += 30*F.relu(pose[:,2:4].abs().log().diff(dim=1).abs()-1.607).square().sum()
        if (multi and step in (160, 210, 240, 260)) or (not multi and step and step%10==0):
            history.append(pose.detach().tolist())
        loss.backward()
        optimizer.step()
    return dict(seconds=time.perf_counter()-start, history=history)

torch.manual_seed(55321 if target=='v5joint' else 42017)
for key, case in source["cases"].items():
    field = distance_field(case)
    frames = []
    for trial in range(16 if multi else 1):
        result = solve(case, field, trial)
        frames.extend(result["history"])
        print(key, trial, round(result["seconds"], 3), flush=True)
    (root / (key+'-'+target+'-frames.json')).write_text(json.dumps(frames))

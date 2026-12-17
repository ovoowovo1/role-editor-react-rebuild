"""Train a depth-one boosted regression ensemble and small PyTorch ranker."""
from pathlib import Path
import json
import numpy as np
import torch
from torch import nn

root = Path("reports/black-fill-visuals")
torch.manual_seed(773)
device = "cuda" if torch.cuda.is_available() else "cpu"
print(torch.cuda.get_device_name() if device == "cuda" else device)
x, y, groups = [], [], []
rejected = 0
with (root / "synthetic.ndjson").open() as data:
    for line in data:
        example = json.loads(line)
        start = len(x)
        for features, legal, score, debt in example["rows"]:
            if not legal:
                rejected += 1
                continue  # The graph rejects unresolved debt before ranking.
            x.append(features)
            y.append(score)
        if example["id"] == 8999:
            cut = len(x)
        if example["id"] >= 9000 and len(x) > start + 1:
            groups.append((start, len(x)))

X = torch.tensor(x, device=device)
Y = torch.tensor(y, device=device)
mean, std = X[:cut].mean(0), X[:cut].std(0).clamp(min=1e-5)
Z = (X - mean) / std
# Least-squares gradient boosting. Compute each residual split on the GPU.
cuts = torch.quantile(X[:cut], torch.arange(1, 16, device=device) / 16, dim=0)
tests = (X[:, None, :] <= cuts).flatten(1).float()
sizes = tests[:cut].sum(0)
intercept = Y[:cut].mean()
pred = torch.full_like(Y, intercept.item())
trees = []
for _ in range(96):
    err = Y[:cut] - pred[:cut]
    left = tests[:cut].T @ err
    right = err.sum() - left
    l = left / sizes.clamp(min=1)
    r = right / (cut - sizes).clamp(min=1)
    i = int((left*l + right*r).argmax())
    pred += 0.18 * torch.where(tests[:, i].bool(), l[i], r[i])
    trees.append([i % 9, cuts.flatten()[i].item(), 0.18*l[i].item(), 0.18*r[i].item()])

net = nn.Sequential(nn.Linear(9, 32), nn.ReLU(), nn.Linear(32, 16), nn.ReLU(), nn.Linear(16, 1)).to(device)
opt = torch.optim.AdamW(net.parameters(), lr=0.004)
for epoch in range(42):
    for idx in torch.randperm(cut, device=device).split(2048):
        opt.zero_grad()
        loss = (net(Z[idx]).flatten() - Y[idx]).square().mean()
        loss.backward()
        opt.step()

# Evaluate top pick by subsequent four-stroke coverage on held-out shapes.
def metric(scores):
    a = scores.detach().cpu().numpy()
    return np.mean([y[i + a[i:j].argmax()] for i, j in groups]).item()

geo = X[:, 0] + 0.45*X[:, 3]*X[:, 8]
def blend(score):
    return 0.15*geo + 0.85*score.clamp(min=0)

scores = dict(geometry=metric(geo), boosting=metric(blend(pred)), neural=metric(blend(net(Z).flatten())))
model = dict(scores=scores, train=cut, valid=len(y)-cut, rejected=rejected, groups=len(groups),
             selected=max(scores,key=scores.get), intercept=intercept.item(), trees=trees,
             mean=mean.tolist(), std=std.tolist(), weights=[a.tolist() for a in net.parameters()])
print({k:v for k,v in model.items() if k not in ["mean","std","weights","trees"]})
(root / "ranker.json").write_text(json.dumps(model))

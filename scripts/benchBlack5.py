"""Compare single-edit selection on frozen groups; preparation excluded for every ranker."""
import gzip
import numpy as np
import json, time, os
from trainBlack5 import Net, device, paths, root, torch, scores, batch, stage
from statistics import mean

torch.set_num_threads(1)
nets={}
for k,v in [('numeric',False),('cnn',True),('loop',True)]:
    m=Net(v).to(device)
    m.load_state_dict(torch.load(root/(stage+k+'.pt'),map_location=device,weights_only=True))
    nets[k]=m.eval()
old=json.loads((root.parent/'V42'/'edits-model.json').read_text())
weights=[np.asarray(p,np.float32) for p in old['weights']]
mu=np.array(old['mean'],np.float32)
std=np.array(old['std'],np.float32)
def rank(k,x,f,features):
    if k=='geo':
        return np.argmax(features[:,0]-4*(features[:,1]+features[:,2]))
    if k=='old':
        a=(features[:,:9]-mu)/std
        for i in range(0,len(weights),2):
            a=a@weights[i].T+weights[i+1]
            if i+2<len(weights):a=np.maximum(0,a)
        return a.argmax()
    return scores(nets[k](x,f)).argmax().item()
@torch.inference_mode()
def audit(files):
    out={k:[] for k in ['geo','old',*nets]}
    for idx,p in enumerate(files):
        x,f=batch([p])
        features=f[0].cpu().numpy()
        for k in out:
            if idx==0:
                for _ in range(4):rank(k,x,f,features)
            t=time.perf_counter()
            i=rank(k,x,f,features)
            elapsed=(time.perf_counter()-t)*1000
            gain=100*max(0,float(features[i,16]))
            out[k].append((gain,elapsed,float(features[i,17]),int(i)))
    report={}
    for k,rows in out.items():
        gain,ms,legal,choice=zip(*rows)
        report[k]=dict(n=len(gain),meanPP=mean(gain),success=mean([int(g>0) for g in gain]),
           legal=mean(legal),firstMs=ms[0],meanMs=mean(ms),totalMs=sum(ms),
           within1msPP=mean([g if t<=1 else 0 for g,t in zip(gain,ms)]),
           choices=choice,peakMB=torch.cuda.max_memory_allocated()/2**20 if k in nets else 0)
    return report
results={k:audit(paths(k)) for k in ['test','hatR','eggR','irregularR']}
(root/(stage+'-benchmark.json')).write_text(json.dumps(results,indent=2))
for k,v in results['test'].items():print(k,v['n'],v['meanPP'],v['within1msPP'],v['meanMs'])

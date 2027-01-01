"""Train and benchmark Skydow candidate rankers on independently validated edits."""
import gzip, json, time, random, sys, os
from pathlib import Path
import torch
import numpy as np
from torch import nn
from torch.nn import functional as F

root = Path('reports/black-fill-visuals/V5-data')
device = 'cuda' if torch.cuda.is_available() else 'cpu'
torch.manual_seed(521)
random.seed(521)
t0 = time.monotonic()
deadline = min(float(os.getenv('BLACK_END', time.time()+28800)), time.time()+28800)
torch.set_num_threads(2)
stage=os.getenv('BLACK_STAGE','')
def paths(group):
    files=sorted(root.glob(group+'*-*.gz'))
    if group in ['train','val','test','loop']:
        ceiling=int(os.environ.get('BLACK_SHARDS','999'))
        files=[p for p in files if int(p.stem.split('-')[0][len(group):] or '0')<ceiling]
    return files

def batch(files):
    raw = np.stack([np.frombuffer(gzip.decompress(p.read_bytes()),np.uint8) for p in files])
    z = torch.as_tensor(raw[:,:40*128*128],device=device).view(-1,40,128,128).float()/255
    f = torch.as_tensor(raw[:,40*128*128:].copy().view(np.float32),device=device).view(-1,32,18)
    return z, f

class Net(nn.Module):
    def __init__(self, visual):
        super().__init__()
        self.visual = visual
        if visual:
            self.entry = nn.Conv2d(9,16,5,4,2)
            self.block = nn.Sequential(nn.Conv2d(16,16,3,padding=1),nn.ReLU(),nn.Conv2d(16,16,3,padding=1))
            self.end = nn.Sequential(nn.Conv2d(16,24,3,2,1),nn.ReLU(),nn.AdaptiveAvgPool2d(2))
        self.head = nn.Sequential(nn.Linear(15+96*visual,64),nn.ReLU(),nn.Linear(64,32),nn.ReLU(),nn.Linear(32,2))
        self.register_buffer('scale',torch.tensor([500.,100.,100.]+[1.]*12))
    def forward(self,z,f):
        a=f[...,:15]*self.scale
        if self.visual:
            diff=(z[:,8:]-128/255)*2
            x=torch.cat([z[:,:8,None].transpose(1,2).expand(-1,32,-1,-1,-1),diff[:,:,None]],2)
            x=F.relu(self.entry(x.flatten(0,1)))
            v=self.end(F.relu(x+self.block(x))).flatten(1).view(len(z),32,-1)
            a=torch.cat([a,v],2)
        return self.head(a).float()

def scores(pred):
    return pred[...,0]*pred[...,1].sigmoid()
size=16
def chunks(files):
    global size
    i=0
    while i<len(files):
        sub=files[i:i+size]
        yield sub
        i+=len(sub)

@torch.no_grad()
def test(model,files,save=None):
    model.eval()
    results=[]
    started=time.monotonic()
    for sub in chunks(files):
        z,f=batch(sub)
        out=scores(model(z,f))
        if save is not None:
            for p,r in zip(sub,out.tolist()):save[p.stem]=r
        for sc in [f[:,:,0]-f[:,:,1]*4-f[:,:,2]*4,f[:,:,15],out]:
            top=sc.argmax(1,keepdim=True)
            results.append(torch.gather(f[:,:,16:],1,top[:,:,None].expand(-1,-1,2)).squeeze(1).cpu().numpy())
    out={}
    for i,k in enumerate(['geo','old','model']):
        r=np.concatenate(results[i::3])
        out[k]=[float(x) for x in (100*r[:,0].clip(min=0).mean(),(r[:,0]>0).mean(),r[:,1].mean())]
    out['seconds']=time.monotonic()-started
    return out

def train(label,visual,epochs):
    global size
    net=Net(visual).to(device)
    opt=torch.optim.AdamW(net.parameters(),lr=.002)
    scaler=torch.amp.GradScaler('cuda',enabled=device=='cuda')
    base=root/(stage+label+'.pt')
    last=root/(stage+label+'-last.pt')
    best=-1
    if label=='loop' and not last.exists():
        net.load_state_dict(torch.load(root/(stage+'cnn.pt'),weights_only=True,map_location=device))
        best=test(net,paths('val'))['model'][0]
        torch.save(net.state_dict(),base)
    epoch=offset=0
    order=[]
    if last.exists():
        state=torch.load(last,map_location='cpu',weights_only=False)
        net.load_state_dict(state['model'])
        opt.load_state_dict(state['opt'])
        scaler.load_state_dict(state['amp'])
        epoch,offset,best=state['progress']
        order=state['order']
        random.setstate(state['rng'])
        torch.set_rng_state(state['torch'])
        if device=='cuda':torch.cuda.set_rng_state(state['cuda'])
    def checkpoint():
        tmp=last.with_suffix('.tmp')
        torch.save(dict(model=net.state_dict(),opt=opt.state_dict(),amp=scaler.state_dict(),
          progress=(epoch,offset,best),order=order,rng=random.getstate(),torch=torch.get_rng_state(),
          cuda=torch.cuda.get_rng_state() if device=='cuda' else None),tmp)
        tmp.replace(last)
    saved=time.time()
    while epoch<epochs:
        if not order:
            order=paths('train')+(paths('loop') if label=='loop' else [])
            random.shuffle(order)
        net.train()
        while offset<len(order):
            if time.time()>=deadline:
                checkpoint()
                sys.exit('Deadline')
            try:
                z,f=batch(order[offset:offset+size])
                opt.zero_grad(set_to_none=True)
                with torch.autocast(device_type=device,enabled=device=='cuda'):
                    pred=net(z,f)
                    gain=f[:,:,16]*500
                    legal=f[:,:,17]
                    reg=F.smooth_l1_loss(pred[:,:,0],gain,reduction='none')
                    loss=(reg*legal*(1+5*(gain>0))).mean()+F.binary_cross_entropy_with_logits(pred[:,:,1],legal)
                    target=(gain.clamp(0,5)*2-4*(1-legal)).softmax(1)
                    loss+=F.cross_entropy(scores(pred),target)
                scaler.scale(loss).backward()
                scaler.step(opt)
                scaler.update()
                offset+=len(z)
            except torch.cuda.OutOfMemoryError:
                if size==1: raise
                size//=2
                opt.zero_grad(set_to_none=True)
                torch.cuda.empty_cache()
            if time.time()-saved>=590:
                checkpoint()
                saved=time.time()
        q=test(net,paths('val'))
        if q['model'][0]>best:
            best=q['model'][0]
            torch.save(net.state_dict(),base)
        epoch+=1
        row=dict(label=stage+label,epoch=epoch,count=len(order),validation=q,elapsed=time.monotonic()-t0)
        with (root/'curve.jsonl').open('a') as log:log.write(json.dumps(row)+'\n')
        print(label,epoch,len(order),q['model'],flush=True)
        offset=0
        order=[]
        checkpoint()
    net.load_state_dict(torch.load(base,map_location=device,weights_only=True))
    return net

if __name__=='__main__':
    print(device,flush=True)
    second='loop' in sys.argv
    results={}
    for label,visual in ([('loop',True)] if second else [('numeric',False),('cnn',True)]):
        net=train(label,visual,int(os.environ.get('BLACK_EPOCHS','6')))
        predictions={}
        results[label]=test(net,paths('test'),predictions)
        for k in ['hatR','irregularR','eggR']:
            results[label][k]=test(net,paths(k),predictions)
        if label=='cnn':test(net,[p for p in paths('train') if int(p.stem.split('-')[1])<160],predictions)
        (root/(stage+label+'-scores.json')).write_text(json.dumps(predictions))
        results[label]['peakMB']=torch.cuda.max_memory_allocated()/2**20
        print(label,results[label],flush=True)
    (root/(stage+('loop-report.json' if second else 'models.json'))).write_text(json.dumps(results,indent=2))

"""Re-evaluate all sizes on the same held-out families and bootstrap paired changes."""
from trainBlack5 import *
from collections import Counter
out=[]
files=paths('test')
nets={}
for prefix,count in [('',1120),('a',5920),('b',20000),('c',50000),('d',100000),('e',200000)]:
    for key in ['numeric','cnn','loop']:
        p=root/(prefix+key+'.pt')
        if not p.exists():continue
        net=Net(key!='numeric').to(device)
        net.load_state_dict(torch.load(p,map_location=device,weights_only=True))
        nets[(count,key)]=net.eval()
values={k:[] for k in ['geo','old',*nets]}
with torch.no_grad():
    for sub in chunks(files):
        z,f=batch(sub)
        logits={'geo':f[:,:,0]-4*f[:,:,1]-4*f[:,:,2],'old':f[:,:,15]}
        for k,m in nets.items():logits[k]=scores(m(z,f))
        for k,sc in logits.items():
            idx=sc.argmax(1,keepdim=True)
            gains=torch.gather(f[:,:,16],1,idx).flatten().clamp(min=0)*100
            values[k].extend(gains.tolist())
for k,raw in values.items():
    vals=np.array(raw)
    d=vals-np.array(values['geo'])
    rng=np.random.default_rng(7121)
    means=[rng.choice(d,len(d)).mean() for _ in range(1500)]
    row=dict(size=k[0] if isinstance(k,tuple) else 0,model=k[1] if isinstance(k,tuple) else k,
      meanPP=vals.mean(),success=(vals>0).mean(),delta=d.mean(),interval=np.quantile(means,[.025,.975]).tolist(),
      highPP=np.mean([v for v,p in zip(raw,files) if p.name.startswith(('test20','test31'))]))
    print(row['size'],row['model'],round(row['meanPP'],6),round(row['highPP'],6))
    out.append(row)
counts={}
for kind in ['train','val','test','loop']:
    bins=[0]*4
    tokens=set()
    for p in root.glob(kind+'*.json'):
        if '-' in p.stem:continue
        for row in json.loads(p.read_text()):
            c=row['cov']
            bins[int(c>=.75)+int(c>=.85)+int(c>=.9)]+=1
            tokens.add(row['token'])
    counts[kind]={'bins':bins,'tokens':len(tokens)}
print(counts)
(root/'learning.json').write_text(json.dumps(dict(n=len(files),curve=out,distribution=counts),indent=2))

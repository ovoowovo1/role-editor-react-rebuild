from trainBlack5 import *
models={}
for prefix in ['','a','b']:
    for label in ['numeric','cnn','loop']:
        path=root/(prefix+label+'.pt')
        if path.exists():
            model=Net(label!='numeric').to(device)
            model.load_state_dict(torch.load(path,map_location=device,weights_only=True))
            models[prefix+label]=model.eval()
out={}
with torch.no_grad():
    for family in range(106,118):
        files=paths('hold'+str(family))
        if len(files)!=32: raise RuntimeError(str(family))
        vals={}
        for sub in chunks(files):
            z,f=batch(sub)
            ranking={k:scores(m(z,f)) for k,m in models.items()}
            ranking['geo']=f[:,:,0]-4*(f[:,:,1]+f[:,:,2])
            ranking['old']=f[:,:,15]
            for k,v in ranking.items():
                order=v.topk(8).indices
                gain=f[:,:,16].gather(1,order).clamp(min=0)*100
                vals.setdefault(k,[]).extend(torch.stack([gain[:,0],gain.max(1).values],1).cpu().tolist())
        out[family]={k:np.mean(v,axis=0).tolist() for k,v in vals.items()}
avg={k:np.mean([row[k] for row in out.values()],axis=0).tolist() for k in out[106]}
print(avg)
(root/'holdout.json').write_text(json.dumps({'mean':avg,'families':out},indent=2))

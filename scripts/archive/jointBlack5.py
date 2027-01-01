from trainBlack5 import root,stage,Net,torch,device,test,paths
import json
net=Net(True).to(device)
net.load_state_dict(torch.load(root/(stage+'loop.pt'),map_location=device,weights_only=True))
for id in ['hat','egg','irregular']:
    folder=root.parent/'V42'
    best=json.loads((folder/(id+'-v5patch.json')).read_text())
    captured={}
    test(net,paths(id+'P'),captured)
    baseline=best['coveredRatio']
    for file,rank in captured.items():
        edits=json.loads((root/(file+'.json')).read_text())
        chosen=sorted(range(32),key=rank.__getitem__,reverse=True)[:6]
        # Add two exploration choices (25% of the budget).
        j=int(file.split('-')[-1])
        chosen.extend([j%32,(j+16)%32])
        for k in chosen:
            if edits[k] and edits[k]['coveredRatio']>best['coveredRatio']:
                best=edits[k]
    print(id,baseline,best['coveredRatio'])
    (folder/(id+'-v5cnn.json')).write_text(json.dumps(best))

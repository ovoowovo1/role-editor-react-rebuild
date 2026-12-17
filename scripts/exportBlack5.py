import sys, os, json
sys.path.insert(0,'reports/black-fill-visuals/V5-data/onnx-lib')
from trainBlack5 import root, stage, Net, torch, nn, scores, paths
import gzip, numpy as np
class Rank(nn.Module):
    def __init__(self,key):
        super().__init__()
        self.model=Net(True)
        self.model.load_state_dict(torch.load(root/(stage+key+'.pt'),map_location='cpu',weights_only=True))
    def forward(self,image,features):
        return scores(self.model(image,features))
key=sys.argv[1] if len(sys.argv)>1 else 'loop'
net=Rank(key).eval()
if key!='loop': stage+=key
z=torch.zeros(1,40,128,128)
f=torch.zeros(1,32,15)
from torch.onnx import utils
from torch.onnx._globals import GLOBALS
GLOBALS.export_onnx_opset_version=17
with torch.no_grad():
    graph,weights,_=utils._model_to_graph(net,(z,f),input_names=['image','features'],output_names=['score'])
    data,*_=graph._export_onnx(weights,17,{},False,torch.onnx.OperatorExportTypes.ONNX,True,False,{},True,'',{})
    (root/(stage+'-rank.onnx')).write_bytes(data)
# Spread measured browser groups across all test families.
files=paths('test')
files=files[::max(1,len(files)//100)]
pack=[]
for file in files:
    x=gzip.decompress(file.read_bytes())
    q=np.frombuffer(x[655360:],np.float32).reshape(32,18)
    z=torch.from_numpy(np.frombuffer(x[:655360],np.uint8).copy()).float().reshape(1,40,128,128)/255
    f=torch.tensor(q[:,:15]).reshape(1,32,15)
    pack.append([file.name,net(z,f).detach().flatten().tolist()])
(root/(stage+'-compare.json')).write_text(json.dumps(pack))

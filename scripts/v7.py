"""V7 offline scorer. Run from project root after bundling v7Bridge.mjs."""
from pathlib import Path
import subprocess,sys,json,math,time
import numpy as np
import ctypes as ct,torch,os
from scipy.stats import rankdata,spearmanr
ROOT=Path('reports/v7')
NODE='D:/nodejs/node.exe --permission --allow-fs-read=reports/v7 --allow-fs-read=reports/black-fill-visuals/V5/Skydow-hat-V5.twrole --allow-fs-read=public/assets/gaf/decorations.png --allow-fs-write=reports/v7 --allow-fs-read=reports/v57 reports/v7/bridge.mjs'.split()

def check(status):
    if status:raise RuntimeError('CUDA status '+str(status))

class Kernel:
    def __init__(self):
        torch.cuda.init()
        torch.zeros(1,device='cuda')
        self.dll=os.add_dll_directory(os.environ['CUDA_PATH_V12_1']+'/bin')
        lib=ct.WinDLL(os.environ['CUDA_PATH_V12_1']+'/bin/nvrtc64_120_0.dll')
        self.cu=cu=ct.WinDLL('nvcuda.dll')
        ptr=ct.c_void_p
        prog=ptr()
        check(lib.nvrtcCreateProgram(ct.byref(prog),Path('scripts/v7.cu').read_bytes(),b'v7.cu',0,None,None))
        options=(ct.c_char_p*2)(b'--gpu-architecture=compute_89',b'--fmad=false')
        status=lib.nvrtcCompileProgram(prog,2,options)
        size=ct.c_size_t()
        if status:
            lib.nvrtcGetProgramLogSize(prog,ct.byref(size))
            buf=ct.create_string_buffer(size.value)
            lib.nvrtcGetProgramLog(prog,buf)
            raise RuntimeError(buf.value)
        check(lib.nvrtcGetPTXSize(prog,ct.byref(size)))
        buf=ct.create_string_buffer(size.value)
        check(lib.nvrtcGetPTX(prog,buf))
        check(lib.nvrtcDestroyProgram(ct.byref(prog)))
        self.module=ptr();self.fn=ptr()
        check(cu.cuModuleLoadData(ct.byref(self.module),buf))
        check(cu.cuModuleGetFunction(ct.byref(self.fn),self.module,b'raster'))
    def run(self,data,table,poses,g,n):
        b,k,_=poses.shape
        out=torch.empty((b,n,4),device='cuda',dtype=torch.uint8)
        args=[ct.c_void_p(v.data_ptr()) for v in (data,table,poses,out)]
        args.extend(ct.c_double(g[x]) for x in ('x','y','step'))
        args.extend(ct.c_int(x) for x in (g['width'],n,k))
        arr=(ct.c_void_p*len(args))(*map(ct.addressof,args))
        check(self.cu.cuLaunchKernel(self.fn,(n+127)//128,b,1,128,1,1,0,ct.c_void_p(torch.cuda.current_stream().cuda_stream),arr,None))
        return out.cpu().numpy()

def quant(x):
    p=np.array(x,dtype=float)
    p[:,1:3]=p[:,1:3].round(3)
    p[:,3:5]=p[:,3:5].round(4)
    p[:,5]=p[:,5].round(3)%360
    return p

def ranks(scores,ns):
    legal=[i for i,r in enumerate(scores) if r[0]]
    top=max((scores[i][1] for i in legal),default=0)
    def key(i):
        ok,c,l,e,leak,vis,spill,_=scores[i]
        if not ok:return (2,spill,leak,-c)
        return (0,l,e,-c,ns[i]) if c>=top-.005 else (1,-c,l,e,ns[i])
    order=sorted(range(len(ns)),key=key)
    keys=sorted(set(key(i) for i in order))
    labels=rankdata([keys.index(key(i)) for i in range(len(ns))])
    return order,labels,legal

class Case:
    def __init__(self,name):
        self.name=name
        self.node=subprocess.Popen(NODE+[name],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding='utf8')
        info=self.call('init')
        self.mats=info['mats'];self.g=g=info['grid']
        self.tex=np.fromfile(self.path('tex.bin'),np.uint8)
        self.zone=np.fromfile(self.path('zone.bin'),np.uint8).reshape(g['height'],g['width'])
        self.bg=np.fromfile(self.path('bg.bin'),np.float32).reshape(*self.zone.shape,4)
        table=[];off=0
        for w,h,x,y,*_ in self.mats:
            table.append([w,h,x,y,off]);off+=w*h*4
        self.table=np.array(table,float)
        assert off==len(self.tex)
        self.kernel=Kernel()
        self.dtex=torch.as_tensor(self.tex,device='cuda');self.dt=torch.as_tensor(self.table,device='cuda')
    def path(self,s):return ROOT/(self.name+'-'+s)
    def close(self):
        self.node.stdin.close();self.node.wait()
    def call(self,op,ss=None,**kw):
        if ss is not None:kw['stacks']=[s.tolist() for s in ss]
        self.node.stdin.write(json.dumps(dict(op=op,**kw),allow_nan=False)+'\n')
        self.node.stdin.flush()
        return json.loads(self.node.stdout.readline())
    def draw(self,ss):
        g=self.g;n=self.zone.size
        ps=np.zeros((len(ss),max(map(len,ss)),7))
        ps[:,:,0]=-1
        for j,s in enumerate(ss):
            ps[j,:len(s),:5]=s[:,:5]
            angle=s[:,5]*np.pi/180
            ps[j,:len(s),5]=np.cos(angle);ps[j,:len(s),6]=np.sin(angle)
        return self.kernel.run(self.dtex,self.dt,torch.as_tensor(ps,device='cuda'),g,n)
    def score(self,ss):
        self.draw(ss).tofile(self.path('cuda.bin'))
        return self.call('gpu',ss)

def perturb(s,rng,i):
    q=s.copy()
    for _ in range(1 if i<70 else rng.integers(2,5)):
        j=int(rng.integers(len(q)))
        d=float(rng.choice([.002,.005,.012,.03,.06,.12]))
        if i%10==9:
            l=min(len(q)-1,j+1)
            q[[j,l]]=q[[l,j]]
        else:
            q[j,1:3]+=rng.normal(size=2)*d
            q[j,3:5]*=1+rng.normal(size=2)*d*.09
            q[j,5]+=rng.normal()*d*4
    return quant(q)

def stage0(name,seed,batches=10):
    case=Case(name)
    rng=np.random.default_rng(seed)
    bases=[np.array(case.call('fixture',seconds=t)) for t in (90,300,900)]
    results=[];start=time.monotonic()
    for j in range(batches*4):
        base=bases[j%3]
        ss=[];seen=set()
        while len(ss)<100:
            q=perturb(base,rng,len(ss))
            if q.tobytes() in seen or np.array_equal(q,base):continue
            seen.add(q.tobytes());ss.append(q)
        ns=list(map(len,ss))
        gpu=case.score(ss)
        order,rating,_=ranks(gpu,ns)
        # Freeze selections before requesting reference compositions.
        shortlist=order[:10]
        ref=case.call('editor',ss)
        _,actual,legal=ranks(ref,ns)
        valid=len(legal)>=2 and len(set(actual[legal]))>=2
        rho=float(spearmanr(rating[legal],actual[legal]).statistic) if valid else None
        if valid and not np.isfinite(rho):rho=0.
        rec=dict(batch=j,legal=len(legal),valid=valid,rho=rho,
                 hit=bool(any(actual[i]==actual.min() for i in shortlist)) if legal else False,
                 mae=float(np.mean(np.abs(np.array(gpu)[:,1]-np.array(ref)[:,1]))*100),
                 disagreement=sum(x[0]!=y[0] for x,y in zip(gpu,ref)),
                 spill=sum(ref[i][6] for i in shortlist if gpu[i][0]))
        results.append(rec)
        case.path(f'stage-{seed}-{j}.json').write_text(json.dumps(dict(seed=seed,top=shortlist,gpu=gpu,ref=ref,**rec)))
        print(name,rec,flush=True)
        if sum(r['valid'] for r in results)==batches:break
    v=[r for r in results if r['valid']]
    passed=len(v)==batches and all(r['rho']>=.95 for r in v) and sum(r['hit'] for r in v)>=.9*batches and np.mean([r['mae'] for r in results])<=.1 and not any(r['spill'] for r in results)
    report=dict(name=name,seed=seed,batches=batches,passed=bool(passed),results=results,seconds=time.monotonic()-start)
    case.path(f'stage-{seed}.json').write_text(json.dumps(report))
    case.close()
    return passed

if __name__=='__main__':
    for name in sys.argv[3:]:
        stage0(name,int(sys.argv[1]),int(sys.argv[2]))

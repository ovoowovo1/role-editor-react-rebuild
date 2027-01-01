"""Instrument the frozen V5.6 benchmark without changing candidate selection."""
from pathlib import Path
p=Path('reports/v56/bench.mjs')
s=p.read_text(encoding='utf-8')
def edit(a,b):
    global s
    assert s.count(a)==1,a
    s=s.replace(a,b)
edit('    const metrics = measure(pixels, fine, threshold, mask);','''    const metrics = measure(pixels, fine, threshold, mask);
    if(trace)Object.assign(trace,metrics);''')
edit('      const before = champion.verified;','''      const before = champion.verified;
      if(trace)Object.assign(trace,{revived:!history.allows(v),lines:v.result.lineLength,
        exposed:v.result.exposedSamples,visible:visibleCount(v.result),loss:v.result.backgroundLoss});''')
edit('          await acceptRepair(poses);','''          trace={size:size2,round:round2,changed,middle,base:before.coveredRatio,baseLines:before.lineLength,
            baseVisible:visibleCount(before),baseExposed:before.exposedSamples,baseLoss:before.backgroundLoss,
            baseLeak:before.leakSamples,baseArea:before.largestLeakArea};
          await acceptRepair(poses);
          const t=trace;
          trace=null;
          t.reason=champion.verified.result!==before?'accepted':
            t.coveredRatio===undefined?'geometry':t.spillSamples?'spill':t.leakRatio>MAX_LEAK?'leakLimit':
            t.largestLeakArea>=MAX_PATCH?'patchLimit':!t.coveredRatio?'empty':t.revived?'revival':
            t.lines>t.baseLines?'length':t.coveredRatio<t.base?'coverage':t.leakSamples>t.baseLeak?'leak':
            t.largestLeakArea>t.baseArea?'area':t.exposed>t.baseExposed?'exposure':t.loss>t.baseLoss?'loss':
            t.visible>t.baseVisible?'visible':'noGain';
          fs2.appendFileSync(log,JSON.stringify(t)+'\\n');
          total++;''')
s=s[:s.index('if (version === "seed")')]+"""
const log='reports/v57/'+id+'.jsonl';
fs2.writeFileSync(log,'');
let trace=null,total=0;
const snapshots=[90,300,900].map(t=>JSON.parse(fs2.readFileSync(dir+'v56-'+id+'-'+t+'.json')));
const count=x=>Object.values(x.stats).reduce((s,r)=>s+r.trials,0);
const target=count(snapshots[2]);
const sig=r=>JSON.stringify(r.decorations.map(({id,...d})=>d));
const matches=new Set();
const seed=JSON.parse(fs2.readFileSync(dir+'seed-'+id+'.json'));
await repairBlackFill(req,seed.best.decorations,{
 repairRounds:Infinity,neighborhood:{},stop:()=>total>=target&&matches.has(900),
 onProgress:p=>{
   if(p.best)for(const x of snapshots)if(!matches.has(x.time)&&total===count(x)&&sig(p.best)===sig(x.best))matches.add(x.time);
   if(total>target+4)throw Error('divergent replay '+id);
 }
});
fs2.writeFileSync('reports/v57/replay-'+id+'.json',JSON.stringify({total,target,matches:[...matches]}));
"""
Path('reports/v57/replay.mjs').write_text(s,encoding='utf8')

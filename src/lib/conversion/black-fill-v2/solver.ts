import { backdrop } from './backdrop';
import { MAX_POSITION_RANGE } from '../../../constants/editor';
import { searchLayouts } from './beamSearch';
import { place } from './compositor';
import { closingBases, layoutDictionary } from './layoutGenerator';
import { optimizeLayout, repack, redistribute, sealBackdrop } from './layoutOptimizer';
import { materials } from './materialGeometry';
import { contract } from './occlusionPlanner';
import { diagnostic, validator } from './qualityValidator';
import { analyzeShape, makeGrid, cell } from './shapeAnalysis';
import type { BlackFillV2Progress, BlackFillV2Result, Checkpoint, FillRequest, Phase, Pose } from './types';

export interface SearchControl {
  signal?: AbortSignal;
  onProgress?: (p: BlackFillV2Progress) => void;
  stop?: () => boolean;
}

/** A partial diagnostic is never a candidate for application. */
export async function solveBlackFill(request: FillRequest, control:SearchControl = {}):Promise<BlackFillV2Result|null> {
  const {blackThreshold,preferredLayerCount,targetCoverage,positionRange,passes=Infinity}=request.options;
  const start=performance.now();
  let last=start, lastUpdate=start, pass=0, layouts=0;
  let best:BlackFillV2Result|null=null;
  let bestValue=-Infinity;
  const stop=Symbol('stop');
  function report(phase: Phase, preview?:BlackFillV2Progress['diagnostic']) {
    lastUpdate=performance.now();
    control.onProgress?.({phase,layouts,pass,elapsedMs:Math.round(lastUpdate-start),best,diagnostic:preview});
  }
  const tick:Checkpoint=(phase, count=0)=>{
    layouts+=count;
    if(control.signal?.aborted || control.stop?.())throw stop;
    const now=performance.now();
    if(now-lastUpdate>=140)report(phase);
    if(now-last>=45){
      last=now;
      return new Promise<void>(resolve=>setTimeout(resolve,0)).then(()=>{
        if(control.signal?.aborted || control.stop?.())throw stop;
      });
    }
    return undefined;
  };
  try {
    if(control.signal?.aborted)return null;
    report('analyze');
    const shape=analyzeShape(request.draft,Math.min(MAX_POSITION_RANGE,positionRange));
    if(!shape || !shape.radius)return null;
    const pool=await materials(request,tick);
    if(!pool.length)return null;
    const detail = request.underlay?.length ? makeGrid(shape.polygon,shape.dump,shape.extent/210) : undefined;
    const fineShape=detail?{...shape,grid:detail,contrast:await backdrop(request,detail,tick),distance:new Float32Array(detail.zone.length)}:undefined;
    if(fineShape && detail)fineShape.distance=Float32Array.from(detail.zone,(_,i)=>{
      const p=cell(detail,i),g=shape.grid;
      return shape.distance[Math.floor((p.x-g.x)/g.step)+Math.floor((p.y-g.y)/g.step)*g.width]??0;
    });
    const validate=await validator(shape,request,tick);
    shape.contrast=await backdrop(request,shape.grid,tick);
    const preferred=Math.max(1,Math.min(160,Math.round(preferredLayerCount)));
    const exact=targetCoverage===1;
    for(pass=1;pass<=passes;pass++) {
      if(!best && pass>6)break;
      const dense=shape.contrast ? pass%2===1 : pass%2===0;
      const budget=exact ? Math.min(160,40+12*(pass-1)) :
        Math.min(160,preferred+(dense ? Math.round(preferred/5) : 0));
      let passStack:Pose[]=[];
      let passCoverage=-Infinity;
      async function assess(stack:Pose[]) {
        const pause=tick('verify',1);if(pause)await pause;
        const result=await validate(stack);
        if (!result) {
          if(!best && control.onProgress)report('occlude',diagnostic(stack,shape!.grid,blackThreshold));
          return false;
        }
        const quality=result.coveredRatio-170*result.backgroundLoss;
        if(quality>passCoverage){passCoverage=quality;passStack=stack;}
        const reached=result.coveredRatio>=targetCoverage;
        const cost=exact ? 0 : Math.max(0,stack.length-preferred)*(shape?.contrast?0.008:0.002);
        const value=reached ? 2-stack.length/1000+result.coveredRatio/1000 : quality-330*result.backgroundLoss-cost;
        if(value>bestValue || (value===bestValue && result.leakRatio<(best?.leakRatio??1))) {
          best=result;bestValue=value;
          report('verify',diagnostic(stack,shape!.grid,blackThreshold));
        }
        return true;
      }
      report('layout');
      // Plan a terminal contraction from a large pose, including its still
      // coloured core. Try progressively longer seals if the short one leaks.
      const layoutIndex=Math.floor((pass-1)/2)+(shape.contrast ? 1:0); const root=pool[layoutIndex%4===3 ? Math.floor((layoutIndex+1)/4)%Math.min(pool.length,4) : 0];
      const bases=closingBases(shape,root,layoutIndex*0.119);
      let closing:Pose[]=[];
      for(const trim of [2,1,0]) {
        for(const p of bases.slice(0,6)) {
          const sequence=contract(p,shape,trim ? Math.max(0.5,root.ratio-0.03) : root.ratio);
          const proposal=sequence.slice(0,Math.max(1,sequence.length-trim));
          if(await assess(proposal)) {closing=proposal;break;}
        }
        if(closing.length)break;
      }
      if(!closing.length) {
        // Materials with a disconnected body can still terminate directly
        // inside the actual pocket. Never modify either input polygon.
        for(const m of pool.slice(0,6)) {
          const p=closingBases(shape,m,0)[0];
          if(!p) continue;
          const seq=contract(p,shape);
          if(await assess(seq)) {closing=seq;break;}
          const scale=shape.radius/Math.max(1,Math.sqrt(m.colorArea));
          const small=place(m,shape.focus,scale,scale,0);
          if(await assess([small])){closing=[small];break;}
        }
      }
      if(!closing.length)continue;
      const dictionary=await layoutDictionary(shape,pool.slice(0,5),layoutIndex,tick);
      await searchLayouts(shape,dictionary,closing,blackThreshold,budget,tick,assess);
      if(passStack.length) {
        report('optimize');
        await optimizeLayout(passStack,shape,blackThreshold,tick,assess);
        if(shape.contrast){
          const revised=await redistribute(passStack,dictionary,shape,blackThreshold,budget,tick,assess);
          await optimizeLayout(revised,shape,blackThreshold,tick,assess,2);
        }
        if(fineShape)await optimizeLayout(passStack,fineShape,blackThreshold,tick,assess,3,550);
        const compact = !exact && passStack.length > preferred
          ? await repack(passStack,preferred,fineShape??shape,blackThreshold,tick,assess,fineShape?550:65)
          : passStack;
        if(fineShape){
          const seamBudget=exact?budget:Math.min(budget,preferred+Math.ceil(preferred*0.16));
          await sealBackdrop(compact,fineShape,pool.slice(0,7),blackThreshold,seamBudget,tick,assess);
        }
      }
    }
  } catch(error) {
    if(error!==stop)throw error;
  }
  return control.signal?.aborted ? null : best;
}


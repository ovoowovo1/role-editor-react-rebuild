import { screenFan, whiteFan } from '../lib/conversion/black-fill-v2/whiteFan';
import { fringeCandidates, reinforce } from '../lib/conversion/black-fill-v2/fringeRepair';
import { bandSearch, finishRim } from '../lib/conversion/black-fill-v2/edgeBands';
import { gapMap, propose } from '../lib/conversion/black-fill-v2/adaptiveFill';
import { createVerifier, improves, precisionGrid, type Checked } from '../lib/conversion/black-fill-v2/precision';
import { analyzeShape } from '../lib/conversion/black-fill-v2/shapeAnalysis';
import { materials, describe } from '../lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../lib/conversion/black-fill-v2/wasmKernel';
import type { BlackFillV2Result, FillRequest, Material, PrecisionStats } from '../lib/conversion/black-fill-v2/types';

export type PrecisionInput = {request:FillRequest} | {candidate:BlackFillV2Result};
export type PrecisionOutput = {error:string} | {stats:PrecisionStats;best?:BlackFillV2Result;diagnostic?:{width:number;height:number;cells:Uint8Array}};
const scope=globalThis as unknown as {
  postMessage:(output:PrecisionOutput,transfer?:Transferable[])=>void;
  onmessage:(e:MessageEvent<PrecisionInput>)=>void;
};

let pending:BlackFillV2Result|undefined;
scope.onmessage=({data})=>{
  if('request' in data)void run(data.request).catch(e=>scope.postMessage({error:String(e)}));
  else pending=data.candidate;
};

async function run(request:FillRequest){
  const shape=analyzeShape(request.draft,request.options.positionRange);
  if(!shape)throw Error('Invalid fill outline');
  await ensureBlackFillWasm();
  const verifier=createVerifier(request,shape);
  const {width,height}=verifier.grid;
  const {targetCoverage,blackThreshold,maxLayerCount=Infinity}=request.options;
  const pool:Material[]=[];
  if(request.whiteCamp){
    const part=request.parts.find(p=>p.code===(request.whiteCamp==='third'?'third_deco_45':'royal_deco_47'));
    const m=part&&describe(part,request,0);
    if(m)pool.push(m);
  }else pool.push(...await materials(request,()=>undefined));
  const stats:PrecisionStats={seed:0,branch:'verify',attempts:0,outside:0,color:0,noGain:0,limit:0,empty:0};
  const bandsFor=bandSearch(shape,pool,verifier.grid,!!request.whiteCamp,blackThreshold);
  let cells=new Uint8Array(0) as Uint8Array;
  let best:Checked|undefined;
  let gaps:ReturnType<typeof gapMap>[]=[];
  let last=0, edgeRound=0, fringeRound=0, fanRound=0;
  // The fan is specific to the slanted white lip of the third-camp material.
  // Larger grids use a smaller screening buffer, never a smaller acceptance grid.
  const allowFan=request.whiteCamp==='third' && !!pool.length;
  const fanGrid=allowFan && width*height>12_000_000 ? precisionGrid(shape,4) : verifier.grid;
  const localTrial=(current:Checked,seed:number,compact:boolean)=>{
    const stack=current.stack;
    const room=maxLayerCount-stack.length;
    if(!compact && room>0){
      if(seed%32===12 && current.result.coveredRatio>0.97 && current.result.visibleColorSamples){
        const ids=fringeCandidates(stack,verifier.grid,cells,!!request.whiteCamp,blackThreshold);
        if(ids.length){
          const turn=fringeRound++%(ids.length+1);
          return reinforce(stack,turn?[ids[turn-1]]:ids,room);
        }
      }
      if(!request.whiteCamp && current.result.coveredRatio>0.998 && seed%16===14){
        const group=finishRim(shape,pool,verifier.grid,cells,blackThreshold,room,edgeRound++);
        if(group.length)return [...group,...stack];
      }
      const bands=bandsFor(stack,cells,seed,maxLayerCount);
      if(bands)return bands;
    }
    const gap=compact||!gaps.length?null:gaps[seed%2](Math.floor(seed/2));
    return propose(stack,shape,pool,gap,seed,maxLayerCount,!!request.whiteCamp,blackThreshold);
  };
  for(;;){
    // Allow a new global layout between local trials. Coalesce queued drafts.
    await new Promise(resolve=>setTimeout(resolve,best?4:25));
    const compact=best && best.result.coveredRatio>=targetCoverage;
    const incoming=compact || (best && stats.branch==='verify') ? undefined : pending;
    if(incoming || compact)pending=undefined;
    const useFan=allowFan && !incoming && !compact && stats.attempts>0 &&
      (fanRound===0 || (best && stats.seed%384===383));
    if(!best&&!incoming&&!useFan)continue;
    stats.branch=incoming?'verify':compact?'compact':'patch';
    let stack;
    if(incoming)stack=restoreSeedStack(incoming.decorations,pool,request);
    else if(useFan){
      const turn=16+12*fanRound++;
      stats.seed++;
      stack=screenFan(whiteFan(shape,pool[0],maxLayerCount,turn),fanGrid,9);
    }else stack=localTrial(best!,stats.seed++,!!compact);
    stats.attempts++;
    const checked=!stack?.length?'empty':incoming?await verifier.checkSeed(stack,best):await verifier.check(stack,best);
    if(typeof checked==='string')stats[checked]++;
    else if(improves(checked.result,best?.result,targetCoverage)){
      if(compact && best)checked.result.originalLayerCount=best.result.originalLayerCount;
      best=checked;
      cells=verifier.mask(best);
      // Publish the validated preview before the next round of gap analysis.
      scope.postMessage({best:best.result,stats,diagnostic:{width,height,cells}});
      gaps=best.result.coveredRatio>=targetCoverage?[]:[gapMap(verifier.grid,cells,4),gapMap(verifier.grid,cells,2)];
      last=performance.now();
    }else stats.noGain++;
    if(performance.now()-last>600){scope.postMessage({stats});last=performance.now();}
  }
}

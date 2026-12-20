import { bandSearch } from './edgeBands';
import { gapMap, propose } from './adaptiveFill';
import { describe, materials } from './materialGeometry';
import { ensureBlackFillWasm } from './wasmKernel';
import { summarizeGaps } from '../blackAreaFillDiagnostics';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect,it,vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { analyzeShape } from './shapeAnalysis';
import { restoreSeedStack } from './solver';
import { startBlackFillV2 } from '../blackAreaFillWorkerClient';
import { solveWhiteFill } from './whiteFill';
import { createVerifier, precisionGrid, improves } from './precision';
import { computeBoundarySpec, markUnreachableBoundary, measureMaterialInset } from './reachability';
import { createCompactor } from './compaction';
import { outline as polygon } from '../../../test/blackFillFixtures';
import { place, composite } from './compositor';
import type { FillRequest,Material } from './types';

it.runIf(process.env.FILL_CASE)('rechecks an exported black layout from FILL_CASE',async()=>{
  const input=JSON.parse(readFileSync(process.env.FILL_CASE!,'utf8'));
  const outline=({pins}:{pins:number[][]})=>polygon(pins);
  const request:FillRequest={draft:{target:outline(input.target),dump:outline(input.dumps[0]),activeZone:'target'},
    atlas:decodePngFile('public/assets/gaf/decorations.png'),parts:filterPartOptionsByCamp('deco','third'),
    options:{positionRange:60,preferredLayerCount:Infinity,blackThreshold:input.options.blackThreshold,targetCoverage:1}};
  const shape=analyzeShape(request.draft,60)!;
  const white=process.env.FILL_WHITE==='1';
  if(white){
    request.whiteCamp='third';
    request.options.concentrateCyan=process.env.FILL_CYAN!=='0';
    request.options.passes=3;
    request.options.blackThreshold=Number(process.env.FILL_THRESHOLD??input.options.blackThreshold);
  }
  const seedWhite=white?await solveWhiteFill(request,{}):null;
  if(seedWhite)process.stdout.write(JSON.stringify([seedWhite.decorations.length,seedWhite.coveredRatio,seedWhite.leakSamples])+'\n');
  if(white&&!seedWhite)throw Error('Missing white starting layout');
  const stack=restoreSeedStack(seedWhite?.decorations??input.decorations.rows.map(([code,x,y,scaleX,scaleY,rotation]:[string,number,number,number,number,number])=>({code,x,y,scaleX,scaleY,rotation})),[],request);
  expect(stack.length).toBe(seedWhite?.decorations.length??input.result.layerCount);
  await ensureBlackFillWasm();
  const verifier=createVerifier(request,shape);
  const checked=await verifier.checkSeed(stack);
  if(typeof checked==='string')throw Error(checked);
  process.stdout.write(JSON.stringify([checked.result.verification,checked.result.coveredRatio,checked.result.leakSamples])+'\n');
  expect(checked.result.spillSamples).toBe(0);
  const pool=white?[describe(request.parts.find(p=>p.code==='third_deco_45')!,request,0)!]:await materials(request,()=>undefined);
  if(process.env.FILL_SECONDS){
    // Time only local refinement of the restored layout. Input decoding and initial validation are excluded.
    const bandsFor=bandSearch(shape,pool,verifier.grid,white,request.options.blackThreshold);
    const duration=Number(process.env.FILL_SECONDS)*1000;
    const {grid}=verifier;
    let best=checked, cells=verifier.mask(best);
    const maps=()=>[gapMap(grid,cells,4),gapMap(grid,cells,2)];
    let choices=maps();
    const counts:Record<string,number>={};
    const start=performance.now();
    let next=0;
    function report(final=false){
      const v=best.result.verification!;
      const row={seconds:(performance.now()-start)/1000,ratio:v.covered/v.total,missing:v.total-v.covered,layers:best.stack.length,leaks:best.result.leakSamples,spill:best.result.spillSamples,counts};
      process.stdout.write(JSON.stringify(row)+'\n');
      if(final||!next){
        const dist=new Uint16Array(cells.length);
        const {width,height}=grid;
        for(let i=0;i<cells.length;i++)if(grid.zone[i])dist[i]=1+Math.min(dist[i-1],dist[i-width]);
        const bands=[0,0,0,0,0];
        for(let i=cells.length-1;i>=0;i--)if(grid.zone[i]){
          dist[i]=Math.min(dist[i],1+Math.min(dist[i+1],dist[i+width]));
          if(cells[i]!==2 && grid.zone[i]===1)bands[[1,4,8,16,Infinity].findIndex(n=>dist[i]<=n)]++;
        }
        const regions=summarizeGaps({width,height,cells},5);
        process.stdout.write(JSON.stringify({bands,step:grid.step,regions})+'\n');
        if(final && process.env.FILL_OUTPUT)writeFileSync(process.env.FILL_OUTPUT,JSON.stringify({row,bands,regions,verification:v,decorations:best.result.decorations},null,2));
      }
      next+=60000;
    }
    report();
    for(let seed=0;performance.now()-start<duration;seed++){
      await new Promise(resolve=>setTimeout(resolve,4));
      const gap=choices[seed%2](Math.floor(seed/2));
      const trial=(process.env.FILL_BASELINE?null:bandsFor(best.stack,cells,seed,Infinity))??propose(best.stack,shape,pool,gap,seed,Infinity,white,request.options.blackThreshold);
      const candidate=trial?await verifier.check(trial,best):'empty';
      let reason='noGain';
      if(typeof candidate==='string')reason=candidate;
      else if(improves(candidate.result,best.result,1)){
        best=candidate;cells=verifier.mask(best);choices=maps();reason='accepted';
      }
      counts[reason]=(counts[reason]??0)+1;
      if(performance.now()-start>=next && next<duration)report();
    }
    report(true);
    expect(best.result.spillSamples).toBe(0);
    return;
  }
  const gaps=gapMap(verifier.grid,verifier.mask(checked),2);
  let best=checked;
  for(let seed=0;seed<40;seed++){
    const trial=propose(best.stack,shape,pool,gaps(seed),seed,Infinity,white,request.options.blackThreshold);
    if(!trial)continue;
    const candidate=await verifier.check(trial,best);
    if(typeof candidate!=='string' && improves(candidate.result,best.result,1))best=candidate;
  }
  process.stdout.write(JSON.stringify(best.result.verification)+'\n');
  expect(best.result.coveredRatio).toBeGreaterThan(checked.result.coveredRatio);
  expect(best.result.spillSamples).toBe(0);
  expect(best.result.leakSamples).toBeLessThanOrEqual(checked.result.leakSamples);
},Number(process.env.FILL_SECONDS??0)*1000+60000);


function fixture(white:boolean){
  const request:FillRequest={
    whiteCamp:white?'third':undefined,parts:[],atlas:{width:1,height:1,rgba:new Uint8Array(4)},
    draft:{target:polygon([[-5,-5],[5,-5],[5,5],[-5,5]]),dump:polygon([[-1,-1],[1,-1],[0,1]]),activeZone:'target'},
    options:{preferredLayerCount:Infinity,blackThreshold:4,targetCoverage:1,positionRange:60}
  };
  const rgba=new Uint8Array(16*16*4).fill(255);
  if(!white)for(let i=0;i<rgba.length;i+=4)rgba.fill(0,i,i+3);
  const m={part:{id:'test',code:'test',label:'test'},width:16,height:16,originX:-8,originY:-8,rgba,
    core:{x:0,y:0},hull:[{x:-9,y:-9},{x:9,y:-9},{x:9,y:9},{x:-9,y:9}]} as Material;
  const shape=analyzeShape(request.draft,60)!;
  return {request,shape,m};
}

for(const white of [false,true])it((white?'white':'black')+' verifies tiled and whole layouts identically and enforces hard caps',async()=>{
  const {request,shape,m}=fixture(white);
  const p=place(m,{x:2,y:2},0.1,0.1,0);
  const v=createVerifier(request,shape);
  const a=await v.check([p]),b=await createVerifier(request,shape,4096).check([p]);
  if(typeof a==='string'||typeof b==='string')throw Error('Expected valid layout');
  expect(a.result.verification).toEqual(b.result.verification);
  expect(a.result.coveredRatio).toBeGreaterThan(0);
  expect(await v.check([place(m,{x:5,y:2},0.1,0.1,0)])).toBe('outside');
  const identical=await v.check([p],a);
  if(typeof identical==='string')throw Error(identical);
  expect(identical.tiles.every((tile,i)=>tile===a.tiles[i])).toBe(true);
  const two={...a.result,decorations:[...a.result.decorations,...a.result.decorations]};
  expect(improves(a.result,two,a.result.coveredRatio)).toBe(true);
  expect(improves({...a.result,spillSamples:1},two,1)).toBe(false);
  expect(improves({...a.result,coveredRatio:0},two,1)).toBe(false);
  request.options.maxLayerCount=1;
  expect(await v.check([p,p])).toBe('limit');
},20000);

it('finds a subpixel spill between coarse samples even if the supplied hull omits the fringe',async()=>{
  const {request,shape,m}=fixture(false);
  // Deliberately incomplete hull isolates the raster check from geometric rejection.
  const p=place({...m,hull:m.hull.map(({x,y})=>({x:x/2,y:y/2}))},{x:4.585,y:2},0.05,0.05,0);
  const coarse=precisionGrid(shape,1);
  const px=composite([p],coarse);
  expect(coarse.zone.some((z,i)=>!z && px[i*4+3]>=8)).toBe(false);
  expect(await createVerifier(request,shape).check([p])).toBe('outside');
});
it('accepts unlimited white search with a finite construction pass',async()=>{
  const {request}=fixture(true);
  request.atlas=decodePngFile('public/assets/gaf/decorations.png');
  request.parts=filterPartOptionsByCamp('deco','third');
  request.draft.target=polygon([[-16,-12],[16,-12],[16,12],[-16,12]]);
  request.draft.dump=polygon([[-2,-2],[2,-2],[2,2],[-2,2]]);
  request.options.passes=1;
  request.options.concentrateCyan=false;
  const result=await solveWhiteFill(request,{});
  expect(result?.decorations.length).toBeGreaterThan(0);
},30000);
it('keeps coarse previews private and ignores late messages after apply',()=>{
  const workers:MockWorker[]=[];
  class MockWorker {
    constructor(){workers.push(this);}
    postMessage=vi.fn();
    terminate=vi.fn();
    onmessage=vi.fn();
  }
  vi.stubGlobal('Worker',MockWorker);
  vi.stubGlobal('navigator',{hardwareConcurrency:2});
  try{
    const {request}=fixture(true);
    request.options.precisionSearch=true;
    const update=vi.fn();
    const session=startBlackFillV2(request,update,vi.fn());
    const [verify,search]=workers;
    const draft={coveredRatio:1,decorations:[{},{}]};
    search.onmessage({data:{type:'progress',progress:{best:draft,pass:1,layouts:1}}});
    expect(session.stopAndApply()).toBeNull();
    expect(update.mock.lastCall?.[0].best).toBeNull();
    const best={...draft,verification:{scale:8,covered:10,total:10}};
    verify.onmessage({data:{best}});
    expect(search.terminate).toHaveBeenCalled();
    expect(verify.terminate).not.toHaveBeenCalled();
    const reduced={...best,decorations:[{}]};
    verify.onmessage({data:{best:reduced}});
    expect(session.stopAndApply()).toBe(reduced);
    expect(verify.terminate).toHaveBeenCalled();
    verify.onmessage({data:{best}});
    expect(update.mock.lastCall?.[0].best).toBe(reduced);
    expect(session.stopAndApply()).toBeNull();
  }finally{vi.unstubAllGlobals();}
});

it('measures material hull-to-solid inset with a finite fallback at low threshold',()=>{
  const atlas=decodePngFile('public/assets/gaf/decorations.png');
  const thirdParts=filterPartOptionsByCamp('deco','third');
  const royalParts=filterPartOptionsByCamp('deco','royal');
  const dummyDraft={target:polygon([[-10,-10],[10,-10],[10,10],[-10,10]]),dump:polygon([[-2,-2],[2,-2],[0,2]]),activeZone:'target' as const};
  const blackMat=describe(thirdParts.find(p=>p.code==='third_deco_40')!,{
    draft:dummyDraft,atlas,parts:thirdParts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
  },0)!;
  const whiteThird=describe(thirdParts.find(p=>p.code==='third_deco_45')!,{
    draft:dummyDraft,atlas,parts:thirdParts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
  },0)!;
  const whiteRoyalLow=describe(royalParts.find(p=>p.code==='royal_deco_47')!,{
    draft:dummyDraft,atlas,parts:royalParts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
  },0)!;

  expect(measureMaterialInset(blackMat,false,4).minSolidInset).toBeCloseTo(1.0,2);
  expect(measureMaterialInset(whiteThird,true,4).minSolidInset).toBeCloseTo(1.973,2);
  const lowInset=measureMaterialInset(whiteRoyalLow,true,4).minSolidInset;
  expect(Number.isFinite(lowInset)).toBe(true);
  expect(lowInset).toBe(2.0);
  expect(computeBoundarySpec([blackMat],false,4).edgeDeadZone).toBeCloseTo(0.00125,5);
});

it('excludes unreachable boundary cells while keeping zero spill and foreground leak checks',async()=>{
  const {request,shape,m}=fixture(false);
  const p=place(m,{x:2,y:2},0.1,0.1,0);
  const g=precisionGrid(shape,8);
  const beforeTotal=g.total;
  const excluded=markUnreachableBoundary(g,shape,{edgeDeadZone:0.05,minCaliperWidth:10});
  expect(excluded).toBeGreaterThan(0);
  expect(g.total).toBe(beforeTotal-excluded);
  expect(g.zone.some(z=>z===3)).toBe(true);

  const reqWithBg:FillRequest={
    ...request,
    underlay:[{id:'bg',assetId:'bg',code:'bg',name:'bg',x:0,y:0,scaleX:1,scaleY:1,rotation:0,visible:true,opacity:1}]
  };
  const wideMat={...m,hull:m.hull.map(({x,y})=>({x:x*1.5,y:y*1.5}))};
  const v2=createVerifier(reqWithBg,shape,128,[wideMat]);
  const c2=await v2.check([p]);
  if(typeof c2==='string')throw Error(c2);
  expect(c2.result.verification?.excludedBoundary).toBeGreaterThan(0);
  expect(c2.result.spillSamples).toBe(0);
  expect(await v2.check([place(m,{x:5,y:2},0.1,0.1,0)])).toBe('outside');
},20000);

it('compacts exact duplicates and redundant layers with binary-split fallback',async()=>{
  const {request,shape,m}=fixture(false);
  const big=place(m,{x:2,y:2},0.15,0.15,0);
  const buried=place(m,{x:2,y:2},0.05,0.05,0);
  const stack=[buried,buried,big];
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check(stack);
  if(typeof initial==='string')throw Error(initial);

  const compactor=createCompactor();
  let best=initial;
  for(let i=0;i<10;i++){
    const trial=compactor.next(best);
    if(!trial)break;
    const checked=await verifier.check(trial,best);
    if(typeof checked!=='string' && improves(checked.result,best.result,best.result.coveredRatio)){
      best=checked;
      compactor.onAccepted(best,false);
    }
  }
  expect(best.stack.length).toBe(1);
},20000);

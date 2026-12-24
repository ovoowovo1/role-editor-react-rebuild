import { bandSearch } from './edgeBands';
import { gapMap, propose } from './adaptiveFill';
import { describe as describeMaterial, materials } from './materialGeometry';
import { ensureBlackFillWasm, isBlackFillWasmEnabled, setBlackFillWasmEnabled } from './wasmKernel';
import { summarizeGaps } from '../blackAreaFillDiagnostics';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect,it,vi } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { analyzeShape } from './shapeAnalysis';
import { restoreSeedStack } from './solver';
import { startBlackFillV2 } from '../blackAreaFillWorkerClient';
import { solveWhiteFill } from './whiteFill';
import { createVerifier, precisionGrid, improves, shouldPreferCoarseSeed } from './precision';
import { computeBoundarySpec, markUnreachableBoundary, measureMaterialInset } from './reachability';
import { createCompactor } from './compaction';
import { optimizeLayout, repack } from './layoutOptimizer';
import { buildFineOptShape, runShrinkOptimizeHeal } from './cleanRebuild';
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
  const pool=white?[describeMaterial(request.parts.find(p=>p.code==='third_deco_45')!,request,0)!]:await materials(request,()=>undefined);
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

it.each([
  { white: false, wasm: false },
  { white: false, wasm: true },
  { white: true, wasm: false },
  { white: true, wasm: true }
])('classifies transparent tiles exactly with sparse backdrop and boundary zones ($white, $wasm)', async ({ white, wasm }) => {
  const enabled = isBlackFillWasmEnabled();
  setBlackFillWasmEnabled(wasm);
  try {
    if (wasm) expect(await ensureBlackFillWasm()).not.toBeNull();
    const { request, m } = fixture(white);
    request.draft.target = polygon([[-5,-2],[5,-2],[5,2],[-5,2]]);
    request.draft.dump = polygon([[-1,-0.5],[1,-0.5],[1,0.5],[-1,0.5]]);
    request.options.minDecoScale = 0.05;
    // The foreground and colored backdrop are disjoint. Empty foreground
    // tiles with a backdrop must still incur the normal visible/exposed loss.
    const part = {
      id: 'background-test', code: 'background-test', label: 'background-test',
      category: 'deco' as const, mockKind: 'deco' as const, icon: '', accent: '', secondary: '',
      atlas: { texture: '', x: 0, y: 0, width: 2, height: 2, pivotX: 1, pivotY: 1, scale: 1 }
    };
    request.parts = [part];
    request.atlas = { width: 2, height: 2, rgba: new Uint8Array([255,40,80,255,255,40,80,255,255,40,80,255,255,40,80,255]) };
    request.underlay = [{ id: 'bg', assetId: part.id, code: part.code, name: 'bg', x: 3, y: 0,
      scaleX: 0.4, scaleY: 0.4, rotation: 0, visible: true, opacity: 0.75 }];
    const shape = analyzeShape(request.draft, 60);
    if (!shape) throw Error('Invalid sparse layout fixture');
    const foreground = place(m, { x: -3, y: 0 }, 0.11, 0.11, 0);
    const hidden = place(m, { x: -3, y: 0 }, 0.05, 0.05, 0);
    const stack = [hidden, foreground];
    const tiled = createVerifier(request, shape, 128, [m], async () => undefined);
    // A single tile always contains the foreground and cannot take the
    // transparent-tile shortcut, serving as an independent raster reference.
    const whole = createVerifier(request, shape, 8192, [m], async () => undefined);
    const a = await tiled.check(stack);
    const b = await whole.check(stack);
    if (typeof a === 'string' || typeof b === 'string') throw Error('Expected valid sparse layout');
    expect(a.result.verification?.excludedBoundary).toBeGreaterThan(0);
    expect(a.result.verification).toEqual(b.result.verification);
    for (const key of ['coveredRatio','leakSamples','visibleColorSamples','exposedSamples','largestLeakArea','spillSamples'] as const) {
      expect(a.result[key]).toBe(b.result[key]);
    }
    expect(a.result.backgroundLoss).toBeCloseTo(b.result.backgroundLoss, 12);
    if (!white) expect(a.result.backgroundLoss).toBeGreaterThan(0);
    else expect(a.result.exposedSamples).toBeGreaterThan(0);
    expect(Buffer.compare(tiled.mask(a), whole.mask(b))).toBe(0);
    expect(a.tiles.some(t => !t.stack.length && t.cells.some(c => c === 1))).toBe(true);
    expect(await tiled.prescreenCompact([foreground], a)).toBe(await whole.prescreenCompact([foreground], b));
    const compacted = await tiled.check([foreground], a, true);
    const reference = await whole.check([foreground], b, true);
    expect(typeof compacted).toBe(typeof reference);
    if (typeof compacted === 'string' || typeof reference === 'string') expect(compacted).toBe(reference);
    else expect(Buffer.compare(tiled.mask(compacted), whole.mask(reference))).toBe(0);
  } finally {
    setBlackFillWasmEnabled(enabled);
  }
}, 30_000);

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
  const blackMat=describeMaterial(thirdParts.find(p=>p.code==='third_deco_40')!,{
    draft:dummyDraft,atlas,parts:thirdParts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
  },0)!;
  const whiteThird=describeMaterial(thirdParts.find(p=>p.code==='third_deco_45')!,{
    draft:dummyDraft,atlas,parts:thirdParts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
  },0)!;
  const whiteRoyalLow=describeMaterial(royalParts.find(p=>p.code==='royal_deco_47')!,{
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
  const excluded=markUnreachableBoundary(g,shape,{edgeDeadZone:0.05,minCaliperWidth:10,minScale:0.001});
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

it('enforces total-coverage lossless lock when compact=true even below target coverage',async()=>{
  const {request,shape,m}=fixture(false);
  const p1=place(m,{x:2,y:2},0.1,0.1,0);
  const p2=place(m,{x:-2,y:-2},0.1,0.1,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([p1,p2]);
  if(typeof initial==='string')throw Error(initial);
  expect(initial.result.coveredRatio).toBeLessThan(1);

  // Removing p2 drops total covered cells -> MUST be rejected with noGain under compact=true.
  const dropResult=await verifier.check([p1],initial,true);
  expect(dropResult).toBe('noGain');
  expect(improves({...initial.result,coveredRatio:initial.result.coveredRatio-0.01,decorations:[initial.result.decorations[0]]},initial.result,1,true)).toBe(false);
  expect(improves({...initial.result,decorations:[initial.result.decorations[0]]},initial.result,1,true)).toBe(true);

  // Replacing [p1, p2] with a single larger pose at a shifted location that covers >= total cells MUST be accepted!
  const repl=place(m,{x:0,y:0},0.22,0.22,0);
  const swapResult=await verifier.check([repl],initial,true);
  expect(typeof swapResult).not.toBe('string');
  if(typeof swapResult!=='string'){
    expect(swapResult.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
    expect(swapResult.result.spillSamples).toBe(0);
  }
},20000);

it('supports setMode, setPaused, and resumeDecorations in precision session client',()=>{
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
    const {request}=fixture(false);
    request.options.precisionSearch=true;
    const update=vi.fn();
    const session=startBlackFillV2(request,update,vi.fn(),{
      initialMode:'compact',
      resumeDecorations:[{id:'x',assetId:'x',code:'x',name:'x',x:0,y:0,scaleX:0.1,scaleY:0.1,rotation:0,visible:true,opacity:1}]
    });
    // Only the precision verifier worker should spawn when resuming directly into compact mode.
    expect(workers).toHaveLength(1);
    const [verifier]=workers;
    expect(verifier.postMessage).toHaveBeenCalledWith(expect.objectContaining({initialMode:'compact'}));
    session.setPaused?.(true);
    expect(verifier.postMessage).toHaveBeenCalledWith({control:'pause'});
    session.setPaused?.(false);
    expect(verifier.postMessage).toHaveBeenCalledWith({control:'resume'});
    session.setMode?.('coverage');
    // Mode revisions prevent an older worker status from restoring stale UI state.
    expect(verifier.postMessage).toHaveBeenCalledWith({control:'setMode',mode:'coverage',revision:1});
    session.cancel();
  }finally{vi.unstubAllGlobals();}
});

it('absorbs overlapping neighbor layers via compaction absorb stage',async()=>{
  const {request,shape,m}=fixture(false);
  const host=place(m,{x:2,y:2},0.12,0.12,0);
  const tiny=place(m,{x:2.3,y:2},0.06,0.06,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([tiny,host]);
  if(typeof initial==='string')throw Error(initial);
  const compactor=createCompactor(shape,0.05);
  let best=initial;
  for(let i=0;i<24;i++){
    const trial=compactor.next(best);
    if(!trial)break;
    const checked=await verifier.check(trial,best,true);
    if(typeof checked!=='string' && improves(checked.result,best.result,1,true)){
      best=checked;
      compactor.onAccepted(best,compactor.getStage()==='absorb');
    }
  }
  expect(best.stack.length).toBeLessThanOrEqual(initial.stack.length);
  expect(best.result.coveredRatio).toBeGreaterThanOrEqual(initial.result.coveredRatio);
},20000);

it('uses incremental dirty-tile diff identically to full eval and unlocks z===3 pruning via rankRedundancy',async()=>{
  const {request,shape,m}=fixture(false);
  const big=place(m,{x:2,y:2},0.16,0.16,0);
  const buried=place(m,{x:2,y:2},0.06,0.06,0);
  const other=place(m,{x:-2,y:-2},0.12,0.12,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([buried,big,other]);
  if(typeof initial==='string')throw Error(initial);

  const report=verifier.rankRedundancy(initial);
  expect(report.soleSolid[0]).toBe(0);
  expect(report.soleSolid[1]).toBeGreaterThan(0);
  expect(report.soleSolid[2]).toBeGreaterThan(0);

  // Incremental deletion check matches fresh check.
  const inc=await verifier.check([big,other],initial,true);
  const fresh=await verifier.check([big,other]);
  if(typeof inc==='string'||typeof fresh==='string')throw Error('Expected valid check');
  expect(inc.result.verification).toEqual(fresh.result.verification);
  expect(inc.result.leakSamples).toBe(fresh.result.leakSamples);

  const compactor=createCompactor(shape,0.05,verifier.rankRedundancy);
  let best=initial;
  for(let i=0;i<16;i++){
    const trial=compactor.next(best);
    if(!trial)break;
    const checked=await verifier.check(trial,best,true);
    if(typeof checked!=='string' && improves(checked.result,best.result,1,true)){
      best=checked;
      compactor.onAccepted(best,compactor.getStage()==='absorb');
    }
  }
  expect(best.stack.length).toBe(2);
  expect(best.result.coveredRatio).toBe(initial.result.coveredRatio);
},20000);

it('enforces minLayerGainCells in coverage mode and supports 4x prescreenCompact',async()=>{
  const {request,shape,m}=fixture(false);
  const big=place(m,{x:2,y:2},0.16,0.16,0);
  const buried=place(m,{x:2,y:2},0.06,0.06,0);
  const other=place(m,{x:-2,y:-2},0.12,0.12,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([buried,big,other]);
  if(typeof initial==='string')throw Error(initial);

  // Adding a layer with tiny gain (< 256 cells) should be rejected when minLayerGainCells=256.
  const baseRes=initial.result;
  const tinyAdd={
    ...baseRes,
    decorations:[...baseRes.decorations,baseRes.decorations[0]],
    coveredRatio:baseRes.coveredRatio+0.0001,
    verification:{scale:8 as const,covered:(baseRes.verification?.covered??0)+10,total:baseRes.verification?.total??1000}
  };
  expect(improves(tinyAdd,baseRes,1,false,0.0002,256)).toBe(false);
  const bigAdd={
    ...tinyAdd,
    verification:{scale:8 as const,covered:(baseRes.verification?.covered??0)+300,total:baseRes.verification?.total??1000}
  };
  expect(improves(bigAdd,baseRes,1,false,0.0002,256)).toBe(true);

  // 4x prescreen passes dropping buried layer, rejects dropping essential layer `other`.
  expect(await verifier.prescreenCompact([big,other],initial)).toBe(true);
  expect(await verifier.prescreenCompact([buried,big],initial)).toBe(false);

  // Compactor starts directly at trim_dupes for instant duplicate-group binary trimming.
  const compactor=createCompactor(shape,0.05,verifier.rankRedundancy,{pool:[m],white:false,threshold:4});
  expect(compactor.getStage()).toBe('trim_dupes');
},20000);

it('enforces bounded compactFloorCells without drifting and trims duplicate groups',async()=>{
  const {request,shape,m}=fixture(false);
  const a=place(m,{x:2,y:2},0.16,0.16,0);
  const b=place(m,{x:-2,y:-2},0.16,0.16,0);
  const c=place(m,{x:-2,y:2},0.10,0.10,0);
  const dupes=[a,a,a,a,b,c].map(p=>({...p}));
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check(dupes);
  if(typeof initial==='string')throw Error(initial);

  // Measure exact covered cells without `c` to verify floor enforcement precisely.
  const withoutC=await verifier.check(dupes.slice(0,5));
  if(typeof withoutC==='string')throw Error(withoutC);
  const floorCells=withoutC.result.verification!.covered;
  const floorRatio=floorCells/initial.result.verification!.total;
  const dropped=await verifier.check(dupes.slice(0,5),initial,true,floorCells);
  expect(typeof dropped).not.toBe('string');
  if(typeof dropped!=='string'){
    expect(improves(dropped.result,initial.result,1,true,0.0002,0,floorRatio)).toBe(true);
    // Tightening floor by 1 cell rejects the same drop.
    expect(await verifier.check(dupes.slice(0,5),initial,true,floorCells+1)).toBe('noGain');
    // Strict zero-drop rejects dropping an essential layer.
    expect(await verifier.check(dupes.slice(0,5),initial,true)).toBe('noGain');
  }

  // Compactor stage 0 trims a genuinely redundant 10x duplicate group buried under `cover` under strict 0-drop.
  const opaqueRgba=new Uint8Array(m.rgba.length);
  for(let i=0;i<opaqueRgba.length;i+=4){opaqueRgba[i]=0;opaqueRgba[i+1]=0;opaqueRgba[i+2]=0;opaqueRgba[i+3]=255;}
  const opaqueM={...m,rgba:opaqueRgba};
  const solidA=place(opaqueM,{x:2,y:2},0.10,0.10,0);
  const cover=place(opaqueM,{x:2,y:2},0.22,0.22,0);
  const stack10=[...Array.from({length:10},()=>({...solidA})),cover,b];
  const init10=await verifier.check(stack10);
  if(typeof init10==='string')throw Error(init10);
  const compactor=createCompactor(shape,0.05,verifier.rankRedundancy,{pool:[opaqueM],white:false,threshold:4});
  expect(compactor.getStage()).toBe('trim_dupes');
  let accepted:typeof init10|null=null;
  for(let step=0;step<4;step++){
    const trial=compactor.next(init10);
    if(!trial)break;
    const res=await verifier.check(trial,init10,true);
    if(typeof res!=='string'){accepted=res;break;}
  }
  expect(accepted).not.toBeNull();
  expect(accepted!.stack.length).toBeLessThan(stack10.length);
},20000);

it('allows leak headroom within maxLeakRatio at 0% compact and never drops duplicate pairs together',async()=>{
  const {request,shape,m}=fixture(false);
  const a=place(m,{x:2,y:2},0.16,0.16,0);
  const b=place(m,{x:-2,y:-2},0.12,0.12,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([a,b]);
  if(typeof initial==='string')throw Error(initial);

  // At 0% compact (no coverage drop allowed), a net coverage drop MUST still be rejected.
  const baseRes=initial.result;
  const leakyDrop={
    ...baseRes,
    decorations:[baseRes.decorations[0]],
    coveredRatio:baseRes.coveredRatio-0.0001,
    leakSamples:baseRes.leakSamples+5,
    visibleColorSamples:(baseRes.visibleColorSamples??0)+5,
    verification:{scale:8 as const,covered:(baseRes.verification?.covered??0)-10,total:baseRes.verification?.total??100000}
  };
  expect(improves(leakyDrop,baseRes,1,true,0.0002,0)).toBe(false);
  // Same or higher coverage with leak increase still under maxLeakRatio (0.02%) MUST be accepted even at 0%!
  const leakySameCov={
    ...baseRes,
    decorations:[baseRes.decorations[0]],
    leakSamples:baseRes.leakSamples+5,
    visibleColorSamples:(baseRes.visibleColorSamples??0)+5
  };
  expect(improves(leakySameCov,baseRes,1,true,0.0002,0)).toBe(true);
  // Still reject if leaks exceed maxLeakRatio.
  const tooLeaky={...leakySameCov,leakSamples:Math.ceil((baseRes.verification?.total??100000)*0.0002)+10};
  expect(improves(tooLeaky,baseRes,1,true,0.0002,0)).toBe(false);
  // With drop budget > 0 and leaks still under maxLeakRatio (0.02%), accept!
  const floorRatio=baseRes.coveredRatio-0.001;
  expect(improves(leakyDrop,baseRes,1,true,0.0002,0,floorRatio)).toBe(true);
  // Still reject if leaks exceed maxLeakRatio even with drop budget.
  const tooLeakyDrop={...leakyDrop,leakSamples:Math.ceil((baseRes.verification?.total??100000)*0.0002)+10};
  expect(improves(tooLeakyDrop,baseRes,1,true,0.0002,0,floorRatio)).toBe(false);

  // Compactor must advance from failed Pass 1A singleton to Pass 1B budget prune instead of deadlocking.
  const fakeRank=()=>({
    soleSolid:Uint32Array.of(0,5),
    soleMask:Uint32Array.of(0,0),
    gridScale:2 as const
  });
  const compactor=createCompactor(shape,0.05,fakeRank,{pool:[m],white:false,threshold:4},()=>({
    allowDrop:true,
    remainingCells4x:100
  }));
  const t1=compactor.next(initial);
  expect(t1).not.toBeNull();
  expect(t1![0]).toBe(b);
  let sawDropB=false;
  for(let step=0;step<5;step++){
    const t=compactor.next(initial);
    if(t && t.length===1 && t[0]===a){sawDropB=true;break;}
  }
  expect(sawDropB).toBe(true);

  // Pass 1A MUST never queue both copies of an identical poseKey pair in the same batch.
  const dup1=place(m,{x:1,y:1},0.14,0.14,0);
  const dup2=place(m,{x:1,y:1},0.14,0.14,0);
  const initPair=await verifier.check([dup1,dup2,b]);
  if(typeof initPair==='string')throw Error(initPair);
  const zeroRank=()=>({
    soleSolid:Uint32Array.of(0,0,50),
    soleMask:Uint32Array.of(0,0,0),
    gridScale:2 as const
  });
  const pairComp=createCompactor(shape,0.05,zeroRank,{pool:[m],white:false,threshold:4},()=>({
    allowDrop:false,
    remainingCells4x:0
  }));
  // Skip trim_dupes (which removes 1 copy of the pair) or check that trial always keeps >= 1 copy.
  const firstTrial=pairComp.next(initPair);
  expect(firstTrial).not.toBeNull();
  expect(firstTrial!.some(p=>p===dup1||p===dup2)).toBe(true);
},20000);

it('enforces 2x minLayerGainCells for tiny (<0.08) additions and protects structural layers via Silhouette Guard',async()=>{
  const {request,shape,m}=fixture(false);
  const big=place(m,{x:2,y:2},0.16,0.16,0);
  const tiny=place(m,{x:-2,y:-2},0.06,0.06,0);
  const verifier=createVerifier(request,shape,128,[m]);
  const initial=await verifier.check([big]);
  if(typeof initial==='string')throw Error(initial);

  // Adding a < 0.08 micro-layer requires 2x minLayerGainCells (512 cells when minLayerGainCells=256).
  const baseRes=initial.result;
  const tinyDeco={...baseRes.decorations[0],scaleX:0.06,scaleY:0.06};
  const addTinySmall={
    ...baseRes,
    decorations:[...baseRes.decorations,tinyDeco],
    coveredRatio:baseRes.coveredRatio+0.001,
    verification:{scale:8 as const,covered:(baseRes.verification?.covered??0)+300,total:baseRes.verification?.total??100000}
  };
  expect(improves(addTinySmall,baseRes,1,false,0.0002,256)).toBe(false);
  const addTinyBig={
    ...addTinySmall,
    verification:{scale:8 as const,covered:(baseRes.verification?.covered??0)+600,total:baseRes.verification?.total??100000}
  };
  expect(improves(addTinyBig,baseRes,1,false,0.0002,256)).toBe(true);

  // Silhouette Guard must skip structural (>=0.12) layer exceeding maxSingleLayerDrop2x while still pruning tiny layer.
  const initBoth=await verifier.check([big,tiny]);
  if(typeof initBoth==='string')throw Error(initBoth);
  const rank=()=>({soleSolid:Uint32Array.of(80,10),soleMask:Uint32Array.of(0,0),gridScale:2 as const});
  const compactor=createCompactor(shape,0.05,rank,{pool:[m],white:false,threshold:4},()=>({
    allowDrop:true,
    remainingCells4x:500,
    maxSingleLayerDrop2x:30
  }));
  const trial=compactor.next(initBoth);
  expect(trial).not.toBeNull();
  expect(trial!.length).toBe(1);
  // Must keep `big` (structural) and drop `tiny`!
  expect(trial![0]).toBe(big);
},20000);

it('optimizeLayout and repack enforce minScale and shrink redundant layers cleanly',async()=>{
  await ensureBlackFillWasm();
  const atlas=decodePngFile('public/assets/gaf/decorations.png');
  const parts=filterPartOptionsByCamp('deco','third');
  const req:FillRequest={
    draft:{target:polygon([[-12,-12],[12,-12],[12,12],[-12,12]]),dump:polygon([[-2,-2],[2,-2],[2,2],[-2,2]]),activeZone:'target'},
    atlas,parts,options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4,minDecoScale:0.05,maxLeakRatio:0.0002}
  };
  const shape=analyzeShape(req.draft,60)!;
  const fineShape=await buildFineOptShape(req,shape,96);
  const m=describeMaterial(parts.find(p=>p.code==='third_deco_40')!,req,0)!;
  const minScale=0.05;
  const base=place(m,{x:0,y:0},0.06,0.06,0,m.core);
  const dupes=Array.from({length:10},(_,i)=>place(m,{x:(i%3-1)*0.1,y:(Math.floor(i/3)-1)*0.1},0.06,0.06,0,m.core));
  const stack=[base,...dupes];
  const opted=await optimizeLayout(stack,fineShape,4,()=>undefined,async()=>undefined,1,85,minScale);
  for(const p of opted){
    expect(Math.min(Math.abs(p.sx),Math.abs(p.sy))).toBeGreaterThanOrEqual(minScale);
  }
  const repacked=await repack(stack,6,fineShape,4,()=>undefined,async()=>undefined,85,minScale);
  expect(repacked.length).toBeLessThanOrEqual(6);
  for(const p of repacked){
    expect(Math.min(Math.abs(p.sx),Math.abs(p.sy))).toBeGreaterThanOrEqual(minScale);
  }
  // Build a valid pure-black synthetic sprite so 8x checkSeed passes without MAX_PATCH rejection.
  const pureRgba=new Uint8Array(16*16*4);
  for(let i=0;i<16*16;i++){pureRgba[i*4]=0;pureRgba[i*4+1]=0;pureRgba[i*4+2]=0;pureRgba[i*4+3]=255;}
  const pureM:Material={...m,width:16,height:16,originX:-8,originY:-8,rgba:pureRgba,core:{x:0,y:0},pivot:{x:0,y:0},
    hull:[{x:-8,y:-8},{x:8,y:-8},{x:8,y:8},{x:-8,y:8}],area:256,blackArea:256,colorArea:0,ratio:0,rimLength:16};
  const pureStack=Array.from({length:10},(_,i)=>place(pureM,{x:(i%2-0.5)*0.2,y:0},0.4,0.4,0,pureM.core));
  const verifier=createVerifier(req,shape,128,[pureM]);
  const initial=await verifier.checkSeed(pureStack);
  if(typeof initial==='string')throw Error(initial);
  const res=await runShrinkOptimizeHeal({
    best:initial,
    fineShape,
    shape,
    pool:[pureM],
    verifier,
    white:false,
    threshold:4,
    minScale,
    maxLeakRatio:0.0002,
    compactMaxDropRatio:0.005,
    compactFloor:{
      cells:Math.max(1,Math.floor((initial.result.verification?.covered??1)*0.99)),
      ratio:Math.max(0.01,initial.result.coveredRatio-0.005)
    },
    round:0
  });
  expect(res).not.toBeNull();
  expect(res!.stack.length).toBeLessThan(initial.stack.length);
  expect(res!.result.spillSamples).toBe(0);
},25000);

it('allows a verified white fan to replace a spotless seed within the selected leak budget', async () => {
  const { improvesWhite } = await import('./whitePrecision');
  const { request, shape, m } = fixture(true);
  const verifier = createVerifier(request,shape);
  const seed = await verifier.check([place(m,{x:2,y:2},0.1,0.1,0)]);
  if (typeof seed === 'string') throw Error(seed);
  const old = seed.result;
  const next = {...old, leakSamples:1, coveredRatio:0.83,
    verification:{...old.verification!,covered:Math.floor(old.verification!.total*0.83)}};
  expect(improvesWhite(next,old,0.0002)).toBe(true);
  expect(improvesWhite(next,old,0)).toBe(false);
  expect(improvesWhite({...next,spillSamples:1},old,0.0002)).toBe(false);
  expect(improvesWhite(old,next,0.0002)).toBe(false);
});


it('prioritizes a large coarse gain only after successful black verification',()=>{
  expect(shouldPreferCoarseSeed(false,true,0.49,0.92)).toBe(true);
  expect(shouldPreferCoarseSeed(false,true,0.92,0.97)).toBe(true);
  expect(shouldPreferCoarseSeed(false,true,0.97,0.98)).toBe(false);
  expect(shouldPreferCoarseSeed(false,true,0.92,0.89)).toBe(false);
  expect(shouldPreferCoarseSeed(false,false,0.49,0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(true,true,0.49,0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(false,true,undefined,0.92)).toBe(false);
  expect(shouldPreferCoarseSeed(false,true,0.49,undefined)).toBe(false);
});

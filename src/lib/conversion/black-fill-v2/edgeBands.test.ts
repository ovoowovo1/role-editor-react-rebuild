import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { outline } from '../../../test/blackFillFixtures';
import { analyzeShape } from './shapeAnalysis';
import { describe } from './materialGeometry';
import { contained, place } from './compositor';
import { bandSearch, finishRim, rimFinisher } from './edgeBands';
import { fringeCandidates, reinforce } from './fringeRepair';
import { screenFan, whiteFan } from './whiteFan';
import { restoreSeedStack } from './solver';
import { createVerifier } from './precision';
import { ensureBlackFillWasm } from './wasmKernel';
import type { FillRequest } from './types';

const atlas=decodePngFile('public/assets/gaf/decorations.png');
const parts=filterPartOptionsByCamp('deco','third');
const request:FillRequest={
  draft:{target:outline([[-10,-10],[10,-10],[10,10],[-10,10]]),dump:outline([[-2,-2],[2,-2],[0,2]]),activeZone:'target'},
  atlas, parts, options:{positionRange:60,preferredLayerCount:Infinity,targetCoverage:1,blackThreshold:4}
};
const shape=analyzeShape(request.draft,60)!;
const black=describe(parts.find(p=>p.code==='third_deco_40')!,request,0)!;
const white=describe(parts.find(p=>p.code==='third_deco_45')!,request,0)!;

it('keeps contour proposals within the remaining layer budget and outline',()=>{
  const g=shape.grid;
  const cells=g.zone.slice();
  const plan=bandSearch(shape,[black],g,false,4);
  const stack=[place(black,shape.focus,0.05,0.05,0)];
  expect(plan(stack,cells,0,1)).toBeNull();
  for(let round=0;round<8;round++){
    const next=plan(stack,cells,round,4);
    if(next){
      expect(next.length).toBeLessThanOrEqual(4);
      expect(next.every(p=>contained(p,shape))).toBe(true);
    }
  }
  expect(finishRim(shape,[black],g,cells,4,2,0).length).toBeLessThanOrEqual(2);
});

it('reinforces a translucent lip at its own depth and does not mutate the input',()=>{
  const pose=place(black,{x:0,y:0},0.1,0.1,0,{x:0,y:0});
  const other=place(black,{x:4,y:4},0.1,0.1,0);
  const stack=[pose,other];
  const grid={x:-0.005,y:0.395,width:1,height:1,step:0.01,total:1,zone:Uint8Array.of(1)};
  expect(fringeCandidates(stack,grid,Uint8Array.of(4),false,4)).toEqual([0]);
  expect(reinforce(stack,[0,1],1)).toEqual([pose,pose,other]);
  expect(stack).toHaveLength(2);
});

it('keeps a capped white fan contained and removes exposed cyan strokes',()=>{
  const fan=whiteFan(shape,white,400,16);
  expect(fan.length).toBeGreaterThan(0);
  expect(fan.length).toBeLessThanOrEqual(400);
  expect(fan.every(p=>contained(p,shape))).toBe(true);
  const unsafe=place(white,{x:6,y:6},0.2,0.2,0);
  expect(screenFan([unsafe],shape.grid,9)).toEqual([]);
});

it('supports white and black rimFinisher without duplicating existing poses',()=>{
  const g=shape.grid;
  const cells=new Uint8Array(g.zone.length);
  // Mark a single near-edge cell uncovered.
  const idx=Math.floor(g.height/2)*g.width+g.width-3;
  for(let i=0;i<g.zone.length;i++)if(g.zone[i]===1)cells[i]=2;
  cells[idx]=1;

  const existing=[place(black,shape.focus,0.05,0.05,0)];
  const finisher=rimFinisher(shape,[black],g,false,4,0);
  const next=finisher.next(existing,cells,10);
  if(next){
    expect(next.length).toBeGreaterThan(existing.length);
    const seen=new Set<string>();
    for(const p of next){
      const key=`${p.m.part.code}|${p.x}|${p.y}|${p.sx}|${p.sy}|${p.deg}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
    // Simulate rejection -> binary split keeps queue pending when >1 added pose.
    const addedCount=next.length-existing.length;
    if(addedCount>1){
      expect(finisher.hasPending()).toBe(true);
    }
  }

  const whiteFinisher=rimFinisher(shape,[white],g,true,16,36);
  const whiteNext=whiteFinisher.next([place(white,shape.focus,0.05,0.05,0)],cells,10);
  if(whiteNext){
    expect(whiteNext.every(p=>contained(p,shape))).toBe(true);
  }
});

it('continues whiteFan across multi-pocket shapes',()=>{
  const multiShape={
    ...shape,
    foci:[{focus:{x:-3,y:0},radius:1.2},{focus:{x:3,y:0},radius:1.2}]
  };
  const fan=whiteFan(multiShape,white,200,16);
  expect(fan.length).toBeGreaterThan(0);
  expect(fan.length).toBeLessThanOrEqual(200);
  expect(fan.every(p=>contained(p,multiShape))).toBe(true);
});

for(const mode of ['black','white']){
  it.runIf(process.env.FILL_REPLAY_DIR)('replays '+mode+' diagnostics without a cached mask',async()=>{
    const data=JSON.parse(readFileSync(process.env.FILL_REPLAY_DIR+'/'+mode+'-final.json','utf8'));
    const req:FillRequest={...request,whiteCamp:mode==='white'?'third':undefined,
      draft:{target:outline(data.target.pins),dump:outline(data.dumps[0].pins),activeZone:'target'}};
    const stack=restoreSeedStack(data.decorations.rows.map(([code,x,y,scaleX,scaleY,rotation]:[string,number,number,number,number,number])=>
      ({code,x,y,scaleX,scaleY,rotation})),[],req);
    expect(stack).toHaveLength(data.result.layerCount);
    await ensureBlackFillWasm();
    const verified=await createVerifier(req,analyzeShape(req.draft,60)!).check(stack);
    if(typeof verified==='string')throw Error(verified);
    expect(verified.result.verification).toEqual(data.result.verification);
    expect(verified.result.spillSamples).toBe(0);
    expect(verified.result.leakSamples).toBe(0);
  },180000);
}

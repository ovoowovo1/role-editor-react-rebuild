import { getBlackFillWasmSync } from './wasmKernel';
import { composite, contained, layer, place, toWorld } from './compositor';
import { MAX_LEAK, MAX_PATCH, isColorLeak, isSolidBlack, visibleFlags, isExposed } from './qualityValidator';
import { makeGrid, nearestFocus } from './shapeAnalysis';
import { resolveMaxOutsideCyan } from './whiteFillGeometry';
import { backdropPixels } from './backdrop';
import { computeBoundarySpec, markUnreachableBoundary } from './reachability';
import { screenFan } from './whiteFan';
import type { BlackFillV2Result, FillRequest, Grid, Material, Pose, Shape } from './types';

export function precisionGrid(shape: Shape, scale: 1|2|4|8) {
  const step = Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320));
  return makeGrid(shape.polygon, shape.dumps ?? shape.dump, step / scale);
}

export type Rejection = 'limit'|'outside'|'color'|'noGain'|'empty';
interface Tile {
  stack: Pose[];
  cells: Uint8Array;
  covered: number;
  leaks: number;
  exposed: number;
  visible: number;
  loss: number;
  leakIndices: number[];
}
export interface Checked {
  stack: Pose[];
  tiles: Tile[];
  result: BlackFillV2Result;
}

// Bound the full bilinear footprint, including transparent texels around the sprite.
function bounds(p: Pose) {
  const m = p.m;
  const c = toWorld(p, {x:m.originX+m.width/2, y:m.originY+m.height/2});
  const w = (m.width+1)*Math.abs(p.sx)/2, h = (m.height+1)*Math.abs(p.sy)/2;
  const rx = Math.abs(p.cos)*w+Math.abs(p.sin)*h, ry = Math.abs(p.sin)*w+Math.abs(p.cos)*h;
  return {left:c.x-rx,right:c.x+rx,top:c.y-ry,bottom:c.y+ry};
}

export function improves(next: BlackFillV2Result, old: BlackFillV2Result | undefined, target: number) {
  if (next.spillSamples || !next.verification?.covered) return false;
  if (!old) return true;
  if (next.largestLeakArea > old.largestLeakArea || next.leakSamples > old.leakSamples || (next.visibleColorSamples??0) > (old.visibleColorSamples??0)) return false;
  if (next.coveredRatio < old.coveredRatio) return false;
  if (old.coveredRatio >= target) return next.decorations.length < old.decorations.length;
  return next.coveredRatio > old.coveredRatio || next.decorations.length < old.decorations.length ||
    next.leakSamples < old.leakSamples;
}

export function createVerifier(
  request: FillRequest,
  shape: Shape,
  tileSize = 128,
  pool?: readonly Material[]
) {
  const grid = precisionGrid(shape,8);
  const threshold = request.options.blackThreshold;
  const white = !!request.whiteCamp;
  const cyan = resolveMaxOutsideCyan(threshold,request.whiteCamp==='third' && request.options.concentrateCyan!==false);
  const excludedBoundary = pool?.length
    ? markUnreachableBoundary(grid, shape, computeBoundarySpec(pool, white, threshold))
    : 0;
  const {step,width,height,zone,total} = grid;
  const blocks: {x:number;y:number;grid:Grid}[] = [];
  for(let y=0;y<height;y+=tileSize) for(let x=0;x<width;x+=tileSize) {
    const w=Math.min(width-x,tileSize), h=Math.min(height-y,tileSize);
    const z=new Uint8Array(w*h);
    for(let r=0;r<h;r++) z.set(zone.subarray((y+r)*width+x,(y+r)*width+x+w),r*w);
    blocks.push({x,y,grid:{width:w,height:h,x:grid.x+x*step,y:grid.y+y*step,step,zone:z,total:0}});
  }
  const safe = new WeakSet<Pose>();
  async function check(stack: Pose[], prior?: Checked): Promise<Checked|Rejection> {
    if (!stack.length || !total) return 'empty';
    if (stack.length > (request.options.maxLayerCount??Infinity)) return 'limit';
    for (const p of stack) if(!safe.has(p)){
      if(!contained(p,shape)) return 'outside';
      safe.add(p);
    }
    const boxes=stack.map(bounds);
    if(prior && prior.result.coveredRatio>=request.options.targetCoverage && stack.length>=prior.stack.length)return 'noGain';
    const tiles:Tile[]=[];
    let covered=0, leaks=0, exposed=0, visible=0, loss=0;
    let last=performance.now();
    for (const [index,block] of blocks.entries()) {
      const g=block.grid;
      const local=stack.filter((_,i)=>{
        const b=boxes[i];
        return b.left<=g.x+g.width*step && b.right>=g.x && b.top<=g.y+g.height*step && b.bottom>=g.y;
      });
      let tile=prior?.tiles[index];
      // Poses are immutable. Reuse only when every contributor and its z-order match.
      if(!tile || local.length!==tile.stack.length || !local.every((p,i)=>p===tile!.stack[i])) {
        const wasm=getBlackFillWasmSync();
        const pixels=new Uint8Array(g.zone.length*4);
        if(local.length){
          if(wasm)wasm.composite(local,g,pixels);
          else composite(local,g,pixels);
        }
        const bg=white?undefined:await backdropPixels(request,g,()=>undefined);
        const cells=new Uint8Array(g.zone.length);
        tile={stack:local,cells,covered:0,leaks:0,exposed:0,visible:0,loss:0,leakIndices:[]};
        for(let i=0;i<cells.length;i++){
          const k=i*4,a=pixels[k+3];
          if(!g.zone[i]) { if(a>=8)return 'outside'; continue; }
          if(g.zone[i]===2){ cells[i]=3; continue; }
          const r=pixels[k],green=pixels[k+1],b=pixels[k+2];
          const lo=Math.min(r,green,b),chroma=Math.max(r,green,b)-lo;
          if(cyan && (Math.min(green,b)-r)*a>cyan*255)return 'color';
          const solid=white ? a>=245 && 255-lo<=threshold && chroma<=Math.max(8,threshold)
                            : isSolidBlack(r,green,b,a,threshold);
          const leak=white ? a>=24 && (255-lo>threshold+8 || chroma>Math.max(8,threshold)+4)
                           : isColorLeak(r,green,b,a,threshold);
          if(g.zone[i]===3){
            const fgFlags=white?0:visibleFlags(r,green,b,a,threshold,undefined,0);
            if(leak){
              tile.leaks++;
              tile.leakIndices.push((block.y+Math.floor(i/g.width))*width+block.x+i%g.width);
            }
            if(fgFlags)tile.visible++;
            cells[i]=leak||fgFlags?4:solid?2:0;
            continue;
          }
          const flags=white?0:visibleFlags(r,green,b,a,threshold,bg,k);
          if(solid)tile.covered++;
          if(leak){
            tile.leaks++;
            tile.leakIndices.push((block.y+Math.floor(i/g.width))*width+block.x+i%g.width);
          }
          if(bg){
            const high=Math.max(bg[k],bg[k+1],bg[k+2]);
            const strength=Math.max(high-threshold,high-Math.min(bg[k],bg[k+1],bg[k+2]))/255;
            tile.loss+=(strength*(1-a/255))**2;
          }
          if(flags)tile.visible++;
          if(white?a<245:isExposed(flags))tile.exposed++;
          cells[i]=solid?2:leak||flags?4:1;
        }
      }
      // During compaction, every previously covered sample must remain solid.
      const before=prior?.tiles[index];
      if(before && tile!==before && prior!.result.coveredRatio>=request.options.targetCoverage){
        for(let i=0;i<tile.cells.length;i++)if(before.cells[i]===2 && tile.cells[i]!==2)return 'noGain';
      }
      tiles.push(tile);
      covered+=tile.covered; leaks+=tile.leaks; exposed+=tile.exposed; visible+=tile.visible; loss+=tile.loss;
      if(prior && (leaks>prior.result.leakSamples || (!white && visible>(prior.result.visibleColorSamples??0))))return 'color';
      if(performance.now()-last>40){await new Promise(resolve=>setTimeout(resolve,0));last=performance.now();}
    }
    if(!covered)return 'empty';
    if(!white && leaks/total>MAX_LEAK)return 'color';
    if(prior && leaks>prior.result.leakSamples)return 'color';
    let largestLeakArea=0;
    if(leaks){
      const pending=new Uint8Array(zone.length);
      for(const tile of tiles)for(const i of tile.leakIndices)pending[i]=1;
      for(const tile of tiles)for(const i of tile.leakIndices){
        if(!pending[i])continue;
        const queue=[i];pending[i]=0;
        for(let j=0;j<queue.length;j++){
          const k=queue[j];
          for(let dy=-width;dy<=width;dy+=width)for(let dx=-1;dx<=1;dx++){
            const n=k+dy+dx;
            if(pending[n]){pending[n]=0;queue.push(n);}
          }
        }
        largestLeakArea=Math.max(largestLeakArea,queue.length*step*step);
        if(!white && largestLeakArea>=MAX_PATCH)return 'color';
      }
    }
    const result:BlackFillV2Result={white,decorations:stack.slice().reverse().map(layer),
      originalLayerCount:stack.length,coveredRatio:covered/total,
      verification:{scale:8,covered,total,...(excludedBoundary?{excludedBoundary}:{})},
      spillSamples:0,leakSamples:leaks,leakRatio:leaks/total,visibleColorSamples:white?leaks:visible,
      exposedSamples:exposed,backgroundLoss:loss/total,largestLeakArea};
    return {result,stack,tiles};
  }
  function mask(checked:Checked){
    const cells=new Uint8Array(zone.length);
    blocks.forEach(({x,y,grid:g},i)=>{
      for(let r=0;r<g.height;r++)cells.set(checked.tiles[i].cells.subarray(r*g.width,(r+1)*g.width),(y+r)*width+x);
    });
    return cells;
  }
  // A coarse white preview can hide a cyan fringe straddling a pocket.
  // Move each pose toward its nearest pocket, preserving local overlaps.
  // If shrinking still leaks cyan, salvage by stripping cyan-offending layers.
  async function checkSeed(stack:Pose[],prior?:Checked){
    const initial=await check(stack,prior);
    if(prior || !stack.length || !cyan || initial!=='color')return initial;
    for(const scale of [0.985,0.94,0.84,0.7]){
      const trial=stack.map(p=>{
        const f=nearestFocus(p,shape);
        return place(p.m,{x:f.x+scale*(p.x-f.x),y:f.y+scale*(p.y-f.y)},
          p.sx*scale,p.sy*scale,p.deg*Math.PI/180,{x:0,y:0});
      });
      const verified=await check(trial,prior);
      if(typeof verified!=='string')return verified;
    }
    const salvageGrid=width*height>4_000_000?precisionGrid(shape,4):grid;
    const salvaged=screenFan(stack,salvageGrid,Math.max(9,Math.floor(cyan*0.75)));
    if(salvaged.length){
      const verified=await check(salvaged,prior);
      if(typeof verified!=='string')return verified;
    }
    return initial;
  }
  return {grid,check,checkSeed,mask};
}

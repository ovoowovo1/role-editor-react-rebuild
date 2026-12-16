import { backdrop } from './backdrop';
import { composite, contained, layer } from './compositor';
import { makeGrid } from './shapeAnalysis';
import type { BlackFillV2Result, Checkpoint, Grid, FillRequest, Pose, Shape } from './types';

export const MAX_LEAK=0.005;
export const MAX_PATCH=0.25;

export function measure(pixels: Uint8Array, grid: Grid, threshold: number) {
  const {zone, width, step}=grid;
  const patches=new Uint8Array(zone.length);
  let covered=0, leakSamples=0, spillSamples=0, largestLeakArea=0;
  for(let i=0;i<zone.length;i++) {
    const j=i*4, a=pixels[j+3];
    if(!zone[i]) { if(a>=8)spillSamples++; continue; }
    if(zone[i]===2 || a<100) continue;
    const hi=Math.max(pixels[j],pixels[j+1],pixels[j+2]);
    const chroma=hi-Math.min(pixels[j],pixels[j+1],pixels[j+2]);
    if(a>=245 && hi<=threshold && chroma<=12) covered++;
    if(hi>threshold+16 || chroma>18){ patches[i]=1; leakSamples++; }
  }
  for(let i=0;i<patches.length && leakSamples;i++) if(patches[i]) {
    const queue=[i]; patches[i]=0;
    for(let k=0;k<queue.length;k++) {
      const j=queue[k];
      for(let dy=-width;dy<=width;dy+=width) for(let x=-1;x<=1;x++) {
        const p=j+dy+x;
        if(patches[p]){patches[p]=0;queue.push(p);}
      }
    }
    largestLeakArea=Math.max(largestLeakArea,queue.length*step*step);
  }
  return {coveredRatio:covered/grid.total,leakRatio:leakSamples/grid.total,leakSamples,spillSamples,largestLeakArea};
}

export async function validator(shape: Shape, request: FillRequest, tick: Checkpoint) {
  const threshold = request.options.blackThreshold;
  // Keep the fine pass bounded for very large stage polygons; the outer hull
  // test remains continuous and independent of the sampling resolution.
  const fine=makeGrid(shape.polygon,shape.dump,Math.max(shape.extent/1280,Math.min(1/12,shape.extent/320)));
  const contrast=await backdrop(request,fine,tick);
  const pixels = new Uint8Array(fine.zone.length*4);
  return async (stack: readonly Pose[]):Promise<BlackFillV2Result|null>=>{
    if (!stack.length || !fine.total || !stack.every(p=>contained(p,shape)))return null;
    pixels.fill(0);
    for(const p of stack) {
      composite([p],fine,pixels);
      const pause=tick('verify'); if(pause)await pause;
    }
    const metrics=measure(pixels,fine,threshold);
    if(metrics.spillSamples || metrics.leakRatio>MAX_LEAK || metrics.largestLeakArea>=MAX_PATCH || !metrics.coveredRatio)return null;
    let backgroundLoss=0,exposedSamples=0;
    if(contrast)for(let i=0;i<contrast.length;i++) {
      const exposure=contrast[i]*(1-pixels[4*i+3]/255);
      if(exposure>30/255)exposedSamples++;
      backgroundLoss+=Math.max(0,exposure-0.045)**2;
    }
    return {...metrics,backgroundLoss:backgroundLoss/fine.total,exposedSamples,decorations:stack.slice().reverse().map(layer)};
  };
}

// 0 outside, 1 gap, 2 solid, 3 dump, 4 colour still owed. Never an editable layer.
export function diagnostic(stack: readonly Pose[], grid: Grid, threshold: number) {
  const pixels=composite(stack,grid);
  const cells=grid.zone.map((z,i)=>{
    if(z!==1) return z===2 ? 3 : 0;
    const j=4*i, hi=Math.max(pixels[j],pixels[j+1],pixels[j+2]);
    const chroma=hi-Math.min(pixels[j],pixels[j+1],pixels[j+2]);
    if(pixels[j+3]>=100 && (hi>threshold+16 || chroma>18))return 4;
    return pixels[j+3]>=245 && hi<=threshold && chroma<=12 ? 2 : 1;
  });
  return {width:grid.width,height:grid.height,cells};
}

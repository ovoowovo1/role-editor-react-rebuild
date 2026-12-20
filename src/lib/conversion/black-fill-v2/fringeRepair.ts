import {sample} from './compositor';
import type { Grid, Pose } from './types';

// Opaque but off-colour pixels cannot be repaired from below the entire stack.
// Reinforce the partially transparent, clean lip already covering each seam
// at its own depth. Only the full compositor can approve these trials.
export function fringeCandidates(stack:Pose[],grid:Grid,cells:Uint8Array,white:boolean,threshold:number){
  const hits=new Map<number,number>();
  const c=new Float64Array(4);
  let tested=0;
  for(let i=0;i<cells.length && tested<4096;i++){
    if(cells[i]!==4)continue;
    tested++;
    const x=grid.x+(i%grid.width+0.5)*grid.step;
    const y=grid.y+(Math.floor(i/grid.width)+0.5)*grid.step;
    for(let j=stack.length-1;j>=0;j--){
      const p=stack[j],dx=x-p.x,dy=y-p.y;
      sample(p.m,(dx*p.cos+dy*p.sin)/p.sx-p.m.originX-0.5,
        (dy*p.cos-dx*p.sin)/p.sy-p.m.originY-0.5,c);
      if(c[3]<=1.02)continue;
      const err=white?255-Math.min(c[0],c[1],c[2]):Math.max(c[0],c[1],c[2]);
      if(err<=threshold && c[3]<255)hits.set(j,(hits.get(j)??0)+1);
      break;
    }
  }
  return [...hits].sort((a,b)=>b[1]-a[1]).map(([index])=>index);
}

export function reinforce(stack:Pose[],indices:number[],room:number){
  const out=stack.slice();
  for(const j of indices.slice(0,room).sort((a,b)=>b-a))out.splice(j,0,stack[j]);
  return out;
}

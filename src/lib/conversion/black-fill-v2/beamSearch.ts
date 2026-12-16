import type { Checkpoint, Pose, Shape } from './types';
import { debtOf, edgeMask, flatten, groupDebt, innerMask, pop, stamp, type Stamp } from './occlusionPlanner';

interface Layout { mask: Int32Array; stack: Pose[]; covered: number; score: number; hash:number }
interface Proposal { s:Stamp; gain:number; debt:number; score:number }

function retain<T extends {score:number}>(items:T[], item:T, limit:number) {
  if(items.length===limit && item.score<=items[items.length-1].score)return;
  let i=items.length;
  while(i && items[i-1].score<item.score){items[i]=items[i-1];i--;}
  items[i]=item;
  if(items.length>limit)items.pop();
}

// Rank a future layer against the whole outstanding debt, not just a local
// anchor. If the frontier branches, siblings can merge under one silhouette.
function rank(pool: Stamp[], mask:Int32Array, edge:Int32Array, debt?:Int32Array, priority?:Int32Array) {
  const direct:Proposal[]=[], deferred:Proposal[]=[];
  for(const s of pool) {
    let gain=0, tint=0, boundary=0, paid=0, primary=0;
    for(let j=0;j<s.words.length;j++) {
      const w=s.words[j], visible=~mask[w], fresh=s.solid[j]&visible, due=s.tint[j]&visible;
      gain+=pop(fresh); tint+=pop(due); boundary+=pop(fresh&edge[w]);
      if(debt){paid+=pop(s.solid[j]&debt[w]);primary+=pop(s.solid[j]&priority![w]);}
    }
    if(debt ? !primary || paid<=tint : gain<2)continue;
    // Area and contour gains, cancelled debt, future reduction potential,
    // concentration toward the terminal pocket and cost, all on [0,1].
    const scale=Math.max(1,gain+tint);
    const score=0.30*gain/scale + 0.25*(debt?paid/(paid+tint):gain/scale) + 0.15*boundary/scale +
      0.15*(1-s.pose.m.ratio) + 0.10*s.inward + 0.05*gain/Math.max(gain,s.area);
    const utility=score*(debt ? paid-tint + 0.15*primary + 0.04*gain : (gain+boundary*0.45)/(1+tint/scale));
    const list=tint===0?direct:deferred;
    const limit=debt ? 2 : 4;
    if(list.length<limit || utility>list[limit-1].score)retain(list,{s,gain,debt:tint,score:utility},limit);
  }
  return {direct,deferred};
}

function route(initial:Proposal, layout:Layout, shape:Shape, edge:Int32Array, pool:Stamp[]) {
  const route=[initial.s];
  let pending=debtOf(initial.s,layout.mask);
  for(let step=0;step<3;step++) {
    const component=groupDebt(pending,shape.grid)[0];
    if(!component) break;
    const options=rank(pool,layout.mask,edge,pending,component.bits);
    const next=options.direct[0] && (!options.deferred.length || step===2 || options.direct[0].score>=options.deferred[0].score*0.7)
      ? options.direct[0] : options.deferred[0];
    if(!next) return null;
    pending=debtOf(next.s,layout.mask,pending);route.push(next.s);
  }
  return pending.some(Boolean) ? null : route;
}

/** Bounded beam of complete layout hypotheses. A branch buys a bottom stroke
 * together with up to three future occluders. Backtrack by dropping the entire
 * branch when its debt cannot be closed. The inner sequence is painted last. */
export async function searchLayouts(shape:Shape, poses:Pose[], closing:Pose[], threshold:number,
  budget:number, tick:Checkpoint, inspect:(stack:Pose[])=>Promise<unknown>) {
  const pool:Stamp[]=[];
  for(const pose of poses){
    const s=stamp(pose,shape,threshold);
    if(s.area>=3)pool.push(s);
    const pause=tick('layout'); if(pause)await pause;
  }
  const edge=edgeMask(shape), initial=innerMask(closing,shape,threshold);
  let beam:Layout[]=[{mask:initial,stack:closing,covered:initial.reduce((n,w)=>n+pop(w),0),score:0,hash:0}];
  let best=0;
  for(let depth=0;depth<budget && beam.length;depth++) {
    const next:Layout[]=[];
    for (const layout of beam) {
      if(layout.stack.length>=budget) continue;
      const {direct,deferred}=rank(pool,layout.mask,edge);
      const routes=direct.map(p=>[p.s]);
      if(layout.stack.length+1<budget) for(const p of deferred) {
        const path=route(p,layout,shape,edge,pool);
        if(path)routes.push(path);
        const pause=tick('occlude',1);if(pause)await pause;
      }
      for(const path of routes) {
        if(layout.stack.length+path.length>budget) continue;
        let mask=layout.mask;
        for(const s of path)mask=flatten(mask,s);
        let covered=0,outline=0,hash=0;
        for(let i=0;i<mask.length;i++) {
          covered+=pop(mask[i]);outline+=pop(mask[i]&edge[i]);hash=Math.imul(hash^mask[i],16777619);
        }
        if(next.some(n=>n.hash===hash))continue;
        const stack=[...path.map(s=>s.pose),...layout.stack];
        const score=covered+0.4*outline-0.36*(covered-layout.covered)*(path.length-1)/path.length -
          stack.length*shape.grid.total*0.002;
        retain(next,{stack,score,covered,hash,mask},12);
      }
      const pause=tick('occlude',routes.length);if(pause)await pause;
    }
    beam=next;
    if(!beam.length)break;
    const top=beam[0];
    if(top.covered>best && (depth<2 || depth%4===3 || top.stack.length>=budget-1)) {
      await inspect(top.stack);best=top.covered;
    }
    if(top.stack.length>=budget-1)for(const other of beam.slice(1,3))await inspect(other.stack);
  }
}

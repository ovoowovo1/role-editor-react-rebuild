// Exact discrete patch search, always commit with a full editor validation.
import {visibleFlags,isExposed,isSolidBlack,isColorLeak} from './qualityValidator';
import {randomSource} from './layoutGenerator';
import {composite,contained,place,toWorld,footprint} from './compositor';
import type {Checkpoint,Shape,Pose,BlackFillV2Result,Material} from './types';

export async function patchFit(start:Pose[],fine:Shape,threshold:number,tick:Checkpoint,
 current:()=>BlackFillV2Result,inspect:(trial:Pose[])=>Promise<unknown>,
 seed:number,rounds=1,attempts=80){
 const rng=randomSource(seed);
 const shape=fine,g=fine.grid,contrast=fine.contrast;
 const floor=current();
 let stack=start.slice();
 for(let round=0;round<rounds;round++){

  // Batch only the layers being edited. Foreground and background always
  // include every other layer, including occluders in other batches.
  for(let first=0;first<stack.length;first+=32){
   const pause=tick('patch');
   if(pause)await pause;
   for(let j=first;j<Math.min(stack.length,first+32);j++){
    const best=current();
    const index=round%2?j:stack.length-1-j;
    const p=stack[index],c=toWorld(p,p.m.core);
    const corners=p.m.hull.map(q=>toWorld(p,q));
    const extent=Math.max(...corners.map(q=>Math.hypot(q.x-c.x,q.y-c.y)));
    const pad=extent*.23+g.step;
    const xl=Math.max(0,Math.floor((Math.min(...corners.map(q=>q.x))-pad-g.x)/g.step));
    const yl=Math.max(0,Math.floor((Math.min(...corners.map(q=>q.y))-pad-g.y)/g.step));
    const w=Math.min(g.width-xl,Math.ceil((Math.max(...corners.map(q=>q.x))+pad-g.x)/g.step)-xl);
    const h=Math.min(g.height-yl,Math.ceil((Math.max(...corners.map(q=>q.y))+pad-g.y)/g.step)-yl);
    if(w<=0||h<=0||w*h>1_000_000)continue;
    const zone=new Uint8Array(w*h),bg=new Float32Array(w*h);
    for(let y=0;y<h;y++){
     const k=(y+yl)*g.width+xl;
     zone.set(g.zone.subarray(k,k+w),y*w);
     if(contrast)bg.set(contrast.subarray(k,k+w),y*w);
    }
    const sub={...g,x:g.x+xl*g.step,y:g.y+yl*g.step,width:w,height:h,zone};
    const below=composite(stack.slice(0,index),sub);
    const above=stack.slice(index+1);
    // A fully opaque foreground makes any change to the lower pixel immaterial.
    const fixed=composite(above,sub);
    const mask=new Float32Array(w*h*4);
    for(let i=0;i<w*h;i++)if(fixed[i*4+3]===255)mask[4*i+3]=1;
    const buffer=below.slice();
    // Bound the sparse replay buffer even on heavily overlapping layouts.
    let remaining=5_000_000;
    const over:Float64Array[]=[];
    for(const a of above){
     const data:number[]=[];
     footprint(a,sub,(i,v)=>{
      if(zone[i]===1&&mask[4*i+3]!==1 && (remaining-=5)>=0)data.push(i,...v);
     });
     if(remaining<0)break;
     over.push(new Float64Array(data));
    }
    if(remaining<0)continue;
    function blend(i:number,r:number,b:number,t:number,alpha:number){
     const k=4*i,a=alpha/255,back=buffer[k+3]/255*(1-a),out=a+back;
     buffer[k]=Math.round((r*a+buffer[k]*back)/out);
     buffer[k+1]=Math.round((b*a+buffer[k+1]*back)/out);
     buffer[k+2]=Math.round((t*a+buffer[k+2]*back)/out);
     buffer[k+3]=Math.round(out*255);
    }
    function score(q:Pose,locate=false){
     buffer.set(below);
     footprint(q,sub,(i,v)=>{if(zone[i]===1)blend(i,v[0],v[1],v[2],v[3])},mask);
     for(const a of over)for(let k=0;k<a.length;k+=5)blend(a[k],a[k+1],a[k+2],a[k+3],a[k+4]);
     let cov=0,leak=0,loss=0,count=0,visible=0,dx=0,dy=0;
     for(let i=0;i<w*h;i++){
      if(zone[i]!==1||mask[4*i+3]===1)continue;
      const k=i*4,a=buffer[k+3];
      if(isSolidBlack(buffer[k],buffer[k+1],buffer[k+2],a,threshold))cov++;
      if(isColorLeak(buffer[k],buffer[k+1],buffer[k+2],a,threshold))leak++;
      const e=bg[i]*(1-a/255);loss+=e**2;
      const offset=4*((yl+Math.floor(i/w))*g.width+xl+i%w);
      const flags=visibleFlags(buffer[k],buffer[k+1],buffer[k+2],a,threshold,shape.backdropRgba,offset);
      if(flags){
       visible++;
       if(locate){
        dx+=sub.x+(i%w+.5)*g.step-c.x;
        dy+=sub.y+(Math.floor(i/w)+.5)*g.step-c.y;
       }
      }
      if(isExposed(flags))count++;
     }
     return {cov,leak,loss,count,visible,dx,dy};
    }
    const before=score(p,true),choices=[];
    const angle=Math.atan2(before.dy,before.dx);
    const ux=Math.cos(angle),uy=Math.sin(angle);
    for(let i=0;i<attempts;i++){
     if(i%8===0){const pause=tick("patch",8);if(pause)await pause;}
     const f=.0005+.042*rng()**3,dx=(rng()-.5)*f*extent,dy=(rng()-.5)*f*extent;
     // Probe both sides of the visible defect: translate black into it,
     // or move a colored core behind the next stroke.
     const shift=g.step*[.25,-.25,.5,-.5,1,-1][i%6];
     const stretch=1+Math.abs(shift)/Math.max(extent,g.step);
     const q=before.visible&&i<12
      ?place(p.m,{x:c.x+ux*shift,y:c.y+uy*shift},p.sx*(i>=6?stretch:1),p.sy*(i>=6?stretch:1),p.deg*Math.PI/180)
      :place(p.m,{x:c.x+dx,y:c.y+dy},p.sx*(1+f*(rng()*2-1)),p.sy*(1+f*(rng()*2-1)),p.deg*Math.PI/180+f*(rng()*2-1));
     if(!contained(q,shape))continue;
     if(q.m.hull.some(local=>{
      const pt=toWorld(q,local);
      return pt.x<sub.x||pt.y<sub.y||pt.x>sub.x+w*g.step||pt.y>sub.y+h*g.step;
     }))continue;
     const v=score(q);
     if(v.cov<before.cov||v.visible>before.visible||
        (v.cov===before.cov&&v.visible===before.visible&&v.count>=before.count)||v.leak>before.leak+floor.leakSamples-best.leakSamples||
        v.count>before.count+floor.exposedSamples-best.exposedSamples||
        v.loss>before.loss+(floor.backgroundLoss-best.backgroundLoss)*g.total+1e-7)continue;
     choices.push({q,gain:v.cov-before.cov+4*(before.visible-v.visible)+2*(before.count-v.count)});
    }
    for(const {q} of choices.sort((a,b)=>b.gain-a.gain).slice(0,3)){
     const trial=stack.slice();trial[index]=q;
     const prev=best;
     await inspect(trial);
     if(current()!==prev){stack=trial;break;}
    }
   }
  }
 }
 return stack;
}

/** Stage C: Jointly adjust 2-3 neighboring layers around remaining visible defects. */
export async function repairJointNeighbors(
  start:Pose[],
  fine:Shape,
  threshold:number,
  tick:Checkpoint,
  current:()=>BlackFillV2Result,
  inspect:(trial:Pose[])=>Promise<unknown>,
  seed:number
){
  const g=fine.grid;
  const full=composite(start,g);
  const defects:{x:number;y:number}[]=[];
  for(let i=0;i<g.zone.length;i++){
    if(g.zone[i]!==1)continue;
    const k=i*4;
    if(visibleFlags(full[k],full[k+1],full[k+2],full[k+3],threshold,fine.backdropRgba,k)){
      defects.push({x:g.x+(i%g.width+0.5)*g.step,y:g.y+(Math.floor(i/g.width)+0.5)*g.step});
    }
  }
  if(!defects.length)return start;
  const rng=randomSource(seed+919);
  let stack=start.slice();
  const sampleCenters=defects.length<=4?defects:[defects[0],defects[Math.floor(defects.length/2)],defects[defects.length-1]];
  for(const target of sampleCenters){
    const pause=tick('patch');if(pause)await pause;
    const ranked=stack.map((p,idx)=>{
      const corners=p.m.hull.map(q=>toWorld(p,q));
      const minX=Math.min(...corners.map(q=>q.x)),maxX=Math.max(...corners.map(q=>q.x));
      const minY=Math.min(...corners.map(q=>q.y)),maxY=Math.max(...corners.map(q=>q.y));
      const dx=Math.max(minX-target.x,0,target.x-maxX),dy=Math.max(minY-target.y,0,target.y-maxY);
      return {idx,dist:Math.hypot(dx,dy)};
    }).sort((a,b)=>a.dist-b.dist).slice(0,3).map(x=>x.idx);
    if(ranked.length<2)continue;
    const [aIdx,bIdx]=ranked;
    const pa=stack[aIdx],pb=stack[bIdx];
    const ca=toWorld(pa,pa.m.core),cb=toWorld(pb,pb.m.core);
    const da=Math.atan2(target.y-ca.y,target.x-ca.x),db=Math.atan2(target.y-cb.y,target.x-cb.x);
    for(let t=0;t<18;t++){
      const stepA=g.step*(0.4+1.4*rng()),stepB=g.step*(0.4+1.4*rng());
      const scaleA=1+0.035*rng(),scaleB=1+0.035*rng();
      const angA=pa.deg*Math.PI/180+(rng()-0.5)*0.08,angB=pb.deg*Math.PI/180+(rng()-0.5)*0.08;
      const qa=place(pa.m,{x:ca.x+Math.cos(da)*stepA,y:ca.y+Math.sin(da)*stepA},pa.sx*scaleA,pa.sy*scaleA,angA);
      const qb=place(pb.m,{x:cb.x+Math.cos(db)*stepB,y:cb.y+Math.sin(db)*stepB},pb.sx*scaleB,pb.sy*scaleB,angB);
      if(!contained(qa,fine)||!contained(qb,fine))continue;
      const trial=stack.slice();trial[aIdx]=qa;trial[bIdx]=qb;
      const prev=current();
      await inspect(trial);
      if(current()!==prev){stack=trial;break;}
      const pause2=tick('patch',1);if(pause2)await pause2;
    }
  }
  return stack;
}

/** Stage D: Add targeted black layers over remaining visible/exposed defects within cap. */
export async function addDefectPatches(
  start:Pose[],
  fine:Shape,
  pool:readonly Material[],
  threshold:number,
  cap:number,
  tick:Checkpoint,
  current:()=>BlackFillV2Result,
  inspect:(trial:Pose[])=>Promise<unknown>
){
  let stack=start.slice();
  if(stack.length>=cap||!pool.length)return stack;
  const g=fine.grid;
  const full=composite(stack,g);
  const defects:{x:number;y:number}[]=[];
  for(let i=0;i<g.zone.length;i++){
    if(g.zone[i]!==1)continue;
    const k=i*4;
    if(visibleFlags(full[k],full[k+1],full[k+2],full[k+3],threshold,fine.backdropRgba,k)){
      defects.push({x:g.x+(i%g.width+0.5)*g.step,y:g.y+(Math.floor(i/g.width)+0.5)*g.step});
    }
  }
  if(!defects.length)return stack;
  const anchors:{x:number;y:number}[]=[];
  const minSep=Math.max(g.step*6,fine.radius*0.14);
  for(const pt of defects){
    if(anchors.every(a=>Math.hypot(a.x-pt.x,a.y-pt.y)>=minSep)){
      anchors.push(pt);
      if(anchors.length>=4)break;
    }
  }
  for(const target of anchors){
    if(stack.length>=cap)break;
    const pause=tick('patch');if(pause)await pause;
    let added=false;
    for(const m of pool.slice(0,6)){
      const baseScale=Math.max(0.08,Math.min(1.5,g.step*8/Math.max(8,Math.sqrt(m.blackArea))));
      for(const mult of [1.2,0.8,1.8,0.5]){
        const s=baseScale*mult;
        for(const deg of [0,45,90,135]){
          const q=place(m,target,s,s,deg*Math.PI/180);
          if(!contained(q,fine))continue;
          const trial=[...stack,q];
          const prev=current();
          await inspect(trial);
          if(current()!==prev){stack=trial;added=true;break;}
          const pause2=tick('patch',1);if(pause2)await pause2;
        }
        if(added)break;
      }
      if(added)break;
    }
  }
  return stack;
}

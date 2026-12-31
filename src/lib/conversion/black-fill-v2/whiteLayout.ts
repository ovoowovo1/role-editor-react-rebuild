import type {Shape,Material,Pose} from './types';
import {place,contained} from './compositor';
import {planes} from './thirdOptimize';
export function thirdLayout(shape:Shape,m:Material,count:number,turn=2.399963){
 const {focus,radius}=shape, edges=planes(shape);
 const out:Pose[]=[];
 for(let j=0;j<count;j++){
   const a=j*turn,c=Math.cos(a),s=Math.sin(a);
   const limit=Math.min(...edges.map(([u,v,b])=>(b-focus.x*u-focus.y*v)/Math.max(.00001,c*u+s*v)));
   const r=radius*.77*Math.pow(limit/(radius*.77),j/count);
   const x=focus.x+c*r,y=focus.y+s*r;
   let sx=r*.125,sy=r*.064;
   for(let i=0;i<36;i++){
     const q=place(m,{x,y},Math.max(.05,sx),Math.max(.05,sy),a+Math.PI+Math.atan(.161*sx/sy),{x:-5.5,y:0});
     if(contained(q,shape)){out.push(q);break}
     sx*=.87;sy*=.93;
     if(sx<.043&&sy<.045)break;
   }
 }
 const rim:Pose[]=[];
 for(let i=0;i<edges.length;i++){
    const [nx,ny,k]=edges[i];
    const vs=shape.polygon.filter(p=>Math.abs(nx*p.x+ny*p.y-k)<.00001).sort((a,b)=>ny*(a.x-b.x)-nx*(a.y-b.y));
    const a=vs[0],b=vs[vs.length-1];
    const length=Math.hypot(b.x-a.x,b.y-a.y);
    for(const depth of [.38,.25,.16,.09]){
      for(let j=0;j<Math.ceil(length/.60);j++){
      const t=(j+.5)/Math.ceil(length/.60);
        const q=place(m,{x:a.x+(b.x-a.x)*t-depth*nx,y:a.y+(b.y-a.y)*t-depth*ny},.05,.062,Math.atan2(ny,nx)+Math.PI+Math.atan(.161*.05/.062),{x:-5.5,y:0});
        if(contained(q,shape))rim.push(q);
      }
    }
 }
 const distance=(p:Pose)=>Math.hypot(p.x-5.5*p.sx*p.cos-focus.x,p.y-5.5*p.sx*p.sin-focus.y);
 return rim.reverse().slice(0,2048-out.length).concat(out.sort((a,b)=>distance(b)-distance(a)));
}

import {cornersOf} from './whiteRegions';

// Propagate distance through the inside of the mask, never through a notch.
// Bias the route toward the centre of each arm so a growing band has room.
export function concaveLayout(shape:Shape,m:Material,attempt=0){
  const {grid:g,distance}=shape,{width:w,height:h,step,zone}=g;
  const third=m.part.code==='third_deco_45';
  const cost=new Float64Array(zone.length).fill(Infinity);
  const queue:number[]=[];
  const queued=new Uint8Array(zone.length);
  for(let i=0;i<zone.length;i++)if(zone[i]===2){cost[i]=0;queue.push(i);queued[i]=1}
  for(let k=0;k<queue.length;k++){
    const i=queue[k];queued[i]=0;
    for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
      const j=i+dy*w+dx;
      if(!zone[j]||!zone[i+dx]||!zone[i+dy*w]||i%w+dx<0||i%w+dx>=w)continue;
      const next=cost[i]+step*Math.hypot(dx,dy)*(1+.6/(1+distance[j]));
      if(next>=cost[j])continue;
      cost[j]=next;
      if(!queued[j]){queue.push(j);queued[j]=1}
    }
  }
  const ids:number[]=[],prefix:number[]=[];
  let sum=0;
  for(let i=0;i<cost.length;i++)if(zone[i]===1&&isFinite(cost[i])){
    ids.push(i);
    sum+=1+14/(1+cost[i])**1.65;
    prefix.push(sum);
  }
  if(!ids.length)return [];
  const out:{pose:Pose;depth:number}[]=[];
  const push=(x:number,y:number,a:number,depth:number,wide:number,long:number)=>{
    for(let t=0;t<30;t++){
      const u=Math.max(.05,wide),v=Math.max(.05,long);
      const pose=third?place(m,{x,y},v,u,a+Math.PI+Math.atan(.161*v/u),{x:-5.5,y:0}):
        place(m,{x,y},u,v,a-Math.PI/2,{x:0,y:7.5});
      if(contained(pose,shape)){out.push({pose,depth});return}
      if(u===.05&&v===.05)break;
      wide*=.88;long*=.92;
    }
  };
  for(let j=1;j<=3600&&out.length<1370;j++){
    const value=((j*.61803398875+attempt*.3821)%1)*sum;
    let lo=0,hi=ids.length-1;
    while(lo<hi){const mid=(lo+hi)>>1;if(prefix[mid]<value)lo=mid+1;else hi=mid}
    const i=ids[lo],x=i%w,y=Math.floor(i/w);
    let u=0,v=0;
    for(let a=-3;a<=3;a++)for(let b=-3;b<=3;b++){
      const z=cost[i+a+b*w];
      if(x+a>=0&&x+a<w&&y+b>=0&&y+b<h&&isFinite(z)){u+=a*(z-cost[i]);v+=b*(z-cost[i])}
    }
    const r=Math.min(cost[i]+shape.radius,Math.max(2,distance[i]*2.3),10);
    push(g.x+(x+.15+.7*(j*.75487766%1))*step,g.y+(y+.15+.7*(j*.56984029%1))*step,
      Math.atan2(v,u),cost[i],r*.09,r*.153);
  }
  out.sort((a,b)=>b.depth-a.depth);
  const core=out.splice(0).map(o=>o.pose);
  const polygon=cornersOf(shape);
  let perimeter=0,area=0;
  polygon.forEach((p,i)=>{
    const q=polygon[(i+1)%polygon.length];
    perimeter+=Math.hypot(q.x-p.x,q.y-p.y);area+=p.x*q.y-p.y*q.x;
  });
  for(const depth of third?[.076,.145,.23]:[.101,.165,.245]){
    polygon.forEach((p,i)=>{
      const q=polygon[(i+1)%polygon.length];
      const a=Math.atan2(q.y-p.y,q.x-p.x)-Math.sign(area)*Math.PI/2;
      const n=Math.ceil(Math.hypot(q.x-p.x,q.y-p.y)*225/perimeter);
      for(let j=0;j<n;j++){
        const t=(j+.5)/n;
        push(p.x+(q.x-p.x)*t-depth*Math.cos(a),p.y+(q.y-p.y)*t-depth*Math.sin(a),a,depth,third?.085:.074,.05);
      }
    });
  }
  return out.slice(0,2048-core.length).map(o=>o.pose).concat(core);
}



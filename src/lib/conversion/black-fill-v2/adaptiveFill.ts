import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, place, sample, toWorld } from './compositor';
import { cell } from './shapeAnalysis';
import type { Grid, Material, Pose, Shape } from './types';

// Keep one exact 8× sample per occupied bin. A one-sample crack must survive downsampling.
export function gapMap(grid:Grid, cells:Uint8Array, stride:2|4) {
  const w=Math.ceil(grid.width/stride), h=Math.ceil(grid.height/stride);
  const samples=new Int32Array(w*h).fill(-1);
  for(let i=0;i<cells.length;i++) if(cells[i]===1||cells[i]===4){
    samples[Math.floor(i/grid.width/stride)*w+Math.floor((i%grid.width)/stride)]=i;
  }
  const dist=new Uint16Array(samples.length);
  for(let i=0;i<samples.length;i++) if(samples[i]>=0)
    dist[i]=1+Math.min(i%w?dist[i-1]:0,dist[i-w]??0);
  for(let i=samples.length-1;i>=0;i--) if(dist[i])
    dist[i]=Math.min(dist[i],1+Math.min((i+1)%w?dist[i+1]:0,dist[i+w]??0));
  const seen=new Uint8Array(samples.length);
  const regions:number[][]=[];
  for(let i=0;i<samples.length;i++) if(dist[i]&&!seen[i]){
    const region=[i]; seen[i]=1;
    for(let k=0;k<region.length;k++){
      const j=region[k];
      for(const n of [j-w,j+w,j%w?j-1:-1,(j+1)%w?j+1:-1]) if(dist[n]&&!seen[n]){
        region.push(n);seen[n]=1;
      }
    }
    regions.push(region);
  }
  regions.sort((a,b)=>b.length-a.length);
  return (seed:number)=>{
    if(!regions.length)return null;
    const region=regions[seed%2?Math.floor(seed/2)%regions.length:0];
    let index=region[Math.floor((seed*0.61803398875%1)*region.length)];
    if(seed%5===0)for(const i of region)if(dist[i]>dist[index])index=i;
    let xx=0,xy=0,yy=0;
    for(let y=-4;y<=4;y++)for(let x=-4;x<=4;x++){
      if(index%w+x<0||index%w+x>=w||!dist[index+y*w+x])continue;
      xx+=x*x;yy+=y*y;xy+=x*y;
    }
    return {at:cell(grid,samples[index]),angle:Math.atan2(2*xy,xx-yy)/2,
      size:dist[index]*stride*grid.step*2};
  };
}

type Gap=NonNullable<ReturnType<ReturnType<typeof gapMap>>>;
const anchors=new WeakMap<Material, {x:number;y:number}[]>();
// Anchor on opaque target-colour texels. The material's default pivot may be coloured.
function anchor(m:Material,white:boolean,seed:number,threshold:number){
  let list=anchors.get(m);
  if(!list){
    list=[];
    for(let i=0;i<m.rgba.length;i+=4){
      const r=m.rgba[i],g=m.rgba[i+1],b=m.rgba[i+2];
      if(m.rgba[i+3]>=245 && (white?255-Math.min(r,g,b):Math.max(r,g,b))<=threshold)
        list.push({x:m.originX+(i/4)%m.width+0.5,y:m.originY+Math.floor(i/4/m.width)+0.5});
    }
    anchors.set(m,list);
  }
  return list[seed%list.length]??m.core;
}

function resize(p:Pose, amount:number){
  return place(p.m,toWorld(p,p.m.core),p.sx*amount,p.sy*amount,p.deg*Math.PI/180);
}

const topPurityCache=new WeakMap<Material[],Material[]>();
function topMaterials(pool:Material[]):Material[]{
  let cached=topPurityCache.get(pool);
  if(!cached){
    cached=pool.slice().sort((a,b)=>{
      const pa=a.blackArea/Math.max(1,a.blackArea+a.colorArea);
      const pb=b.blackArea/Math.max(1,b.blackArea+b.colorArea);
      return pb-pa || b.blackArea-a.blackArea;
    }).slice(0,5);
    topPurityCache.set(pool,cached);
  }
  return cached;
}

export function propose(stack:Pose[],shape:Shape,pool:Material[],gap:Gap|null,seed:number,
  cap:number,white:boolean,threshold:number,minScale=ORIGINAL_DECO_MIN_SCALE):Pose[]|null{
  if(!stack.length || !pool.length)return null;
  const floorScale=Math.max(ORIGINAL_DECO_MIN_SCALE,minScale);
  if(!gap){
    if(stack.length===1)return null;
    const i=Math.floor(seed/3)%stack.length;
    const out=stack.slice();out.splice(i,1);
    if(seed%3){
      const j=Math.min(i,out.length-1);
      const resized=resize(out[j],1.002+(seed*0.017%0.2));
      if(Math.min(Math.abs(resized.sx),Math.abs(resized.sy))>=floorScale && contained(resized,shape))out[j]=resized;
      if(seed%3===2 && out.length>2)out.splice((j+1)%out.length,1);
    }
    return out;
  }
  const {at,angle,size}=gap;
  // Extend an existing stroke into a slit.
  if(seed%4===1 && stack.length<cap){
    const rgba=new Float64Array(4);
    const step=Math.max(size/2,shape.extent/2500);
    const turn=angle+Math.PI/2+Math.sin(seed*1.7)*0.4;
    for(const sign of [1,-1])for(const factor of [1,2,4,8]){
      const dx=Math.cos(turn)*step*factor*sign,dy=Math.sin(turn)*step*factor*sign;
      for(let i=stack.length-1;i>=0;i--){
        const p=stack[i],x=at.x-dx-p.x,y=at.y-dy-p.y;
        if(Math.min(Math.abs(p.sx),Math.abs(p.sy))<floorScale)continue;
        sample(p.m,(x*p.cos+y*p.sin)/p.sx-p.m.originX-0.5,
          (y*p.cos-x*p.sin)/p.sy-p.m.originY-0.5,rgba);
        if(rgba[3]<245 || (white?255-Math.min(rgba[0],rgba[1],rgba[2]):Math.max(rgba[0],rgba[1],rgba[2]))>threshold)continue;
        const q=place(p.m,{x:p.x+dx,y:p.y+dy},p.sx,p.sy,p.deg*Math.PI/180,{x:0,y:0});
        if(contained(q,shape))return [q,...stack];
      }
    }
  }
  const nearby=stack.map((p,i)=>{
    const c=toWorld(p,p.m.core);
    const r=Math.max(Math.abs(p.sx)*p.m.width,Math.abs(p.sy)*p.m.height);
    return {i,d:Math.hypot(c.x-at.x,c.y-at.y)/Math.max(r,0.001)};
  }).sort((a,b)=>a.d-b.d);
  const index=nearby[seed%Math.min(5,stack.length)].i;
  const p=stack[index];
  if(seed%4===0){
    const out=stack.slice();
    const shift=Math.min(size,shape.grid.step)*(0.05+seed*0.037%0.6);
    const theta=angle+seed*2.39996;
    out[index]=place(p.m,{x:p.x+Math.cos(theta)*shift,y:p.y+Math.sin(theta)*shift},
      p.sx,p.sy,p.deg*Math.PI/180+(seed%9-4)*0.002,{x:0,y:0});
    return out;
  }
  // Only draw new patches from the top 5 highest-purity materials, trying larger strips first.
  const top=topMaterials(pool);
  for(let k=0;k<16;k++){
    const n=seed*17+k;
    const m=top[n%top.length];
    const minSy=k<10?floorScale*1.6:floorScale;
    const sy=Math.max(minSy,size*[2.5,4.0,1.6,1.0,6.0][n%5]/Math.max(1,Math.min(m.width,m.height)));
    const theta=angle+(n%2?Math.PI:0)+(n%7-3)*0.13;
    const piv=anchor(m,white,n,threshold);
    const aspect=[2.0,3.0,4.0,2.5][n%4];
    let pose=place(m,at,Math.min(sy*4.9,sy*aspect),sy,theta,piv);
    if(!contained(pose,shape))pose=place(m,at,sy*1.3,sy,theta,piv);
    if(!contained(pose,shape))pose=place(m,at,sy,sy,theta,piv);
    if(!contained(pose,shape))continue;
    const out=stack.slice();
    // Rebuild privately. A rejected group never changes the committed stack.
    if(out.length>=cap||seed%5===0){
      out.splice(index,1);
      if(out.length && seed%3===0){
        const j=Math.min(index,out.length-1);
        out[j]=resize(out[j],1.005+seed*0.013%0.05);
      }
    }
    out.splice(seed%7===0?out.length:seed%7===1?index:0,0,pose);
    return out;
  }
  return null;
}

import { contained, place, sample } from './compositor';
import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import type { Grid, Material, Pose, Shape } from './types';

type Point={x:number;y:number};
interface Rim { m:Material; pivot:Point; angle:number; length:number; depth:number; solidOffset:number; score:number }

export function poseKey(p: Pose): string {
  return `${p.m.part.code}|${p.x}|${p.y}|${p.sx}|${p.sy}|${p.deg}`;
}

// A sprite may have a long opaque lip with a coloured body. Measure the useful
// width of that lip along each hull edge, in texture coordinates.
export function findRims(pool:Material[],white:boolean,threshold:number){
  const rims:Rim[]=[];
  const rgba=new Float64Array(4);
  const whiteChroma=Math.max(8,threshold);
  for(const m of pool)for(let i=0;i<m.hull.length;i++){
    const a=m.hull[i],b=m.hull[(i+1)%m.hull.length];
    const dx=b.x-a.x,dy=b.y-a.y,length=Math.hypot(dx,dy);
    if(length<3)continue;
    let mass=0,depth=0,solidOffsetSum=0,solidOffsetCount=0;
    for(let k=1;k<16;k++){
      let strip=0,firstSolid=-1;
      for(let d=0.5;d<=6;d+=0.25){
        sample(m,a.x+dx*k/16-dy*d/length-m.originX-0.5,
          a.y+dy*k/16+dx*d/length-m.originY-0.5,rgba);
        if(rgba[3]<8)continue;
        const lo=Math.min(rgba[0],rgba[1],rgba[2]),hi=Math.max(rgba[0],rgba[1],rgba[2]);
        const err=white?255-lo:hi;
        if(err>threshold || (white && hi-lo>whiteChroma))break;
        if(firstSolid<0 && rgba[3]>=245)firstSolid=d;
        strip+=rgba[3]/255;
      }
      if(strip>0){depth+=strip/4;mass++;}
      if(firstSolid>=0){solidOffsetSum+=firstSolid;solidOffsetCount++;}
    }
    if(mass<5)continue;
    depth/=mass;
    const solidOffset=solidOffsetCount?solidOffsetSum/solidOffsetCount:(white?2.0:1.0);
    // Prefer long lips on compact sprites. Oversized bodies fail containment near vertices.
    const score=Math.min(length,32)*depth*(mass/15)**2/Math.max(1,Math.max(m.width,m.height)/35);
    rims.push({m,pivot:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},angle:Math.atan2(dy,dx),length,depth,solidOffset,score});
  }
  return rims.sort((a,b)=>b.score-a.score);
}

function sides(shape:Shape){
  const poly=shape.polygon;
  const list:{a:Point;angle:number;len:number}[]=[];
  for(let i=0;i<poly.length;i++){
    const a=poly[i],b=poly[(i+1)%poly.length];
    const angle=Math.atan2(b.y-a.y,b.x-a.x),len=Math.hypot(b.x-a.x,b.y-a.y);
    const prev=list[list.length-1];
    if(prev && Math.cos(prev.angle-angle)>1-1e-10)prev.len+=len;
    else if(len>0)list.push({a,angle,len});
  }
  return list;
}

// Score the underside only where it can show through. Full 8× composition
// still decides acceptance, including the union of all proposed strokes.
function score(p:Pose,g:Grid,cells:Uint8Array,white:boolean,threshold:number,cyanLimit=0){
  const {m,sx,sy,cos,sin}=p;
  const x=m.originX+m.width/2,y=m.originY+m.height/2;
  const cx=p.x+x*sx*cos-y*sy*sin,cy=p.y+x*sx*sin+y*sy*cos;
  const w=((m.width+1)*sx*Math.abs(cos)+(m.height+1)*sy*Math.abs(sin))/2;
  const h=((m.width+1)*sx*Math.abs(sin)+(m.height+1)*sy*Math.abs(cos))/2;
  const x0=Math.max(0,Math.floor((cx-w-g.x)/g.step)),x1=Math.min(g.width,Math.ceil((cx+w-g.x)/g.step));
  const y0=Math.max(0,Math.floor((cy-h-g.y)/g.step)),y1=Math.min(g.height,Math.ceil((cy+h-g.y)/g.step));
  const stride=Math.max(1,Math.floor(Math.sqrt((x1-x0)*(y1-y0)/50000)));
  const rgba=new Float64Array(4);
  const whiteChroma=Math.max(8,threshold)+2;
  let gain=0;
  for(let row=y0;row<y1;row+=stride){
    const dy=g.y+(row+0.5)*g.step-p.y;
    for(let col=x0;col<x1;col+=stride){
      const i=row*g.width+col;
      if(cells[i]!==1 && cells[i]!==4)continue;
      const dx=g.x+(col+0.5)*g.step-p.x;
      sample(m,(dx*cos+dy*sin)/sx-m.originX-0.5,(dy*cos-dx*sin)/sy-m.originY-0.5,rgba);
      if(rgba[3]<8)continue;
      if(white && cyanLimit>0 && (Math.min(rgba[1],rgba[2])-rgba[0])*rgba[3]>cyanLimit*255)return 0;
      const lo=Math.min(rgba[0],rgba[1],rgba[2]),hi=Math.max(rgba[0],rgba[1],rgba[2]);
      const err=white?255-lo:hi;
      if(err>threshold+2 || (white && hi-lo>whiteChroma))return 0;
      gain+=rgba[3]/255;
    }
  }
  return gain*stride*stride;
}

export function edgePlanner(shape:Shape,pool:Material[],grid:Grid,white:boolean,threshold:number){
  const rims=findRims(pool,white,threshold);
  const edges=sides(shape);
  return (cells:Uint8Array,round:number,room:number)=>{
    if(!rims.length || room<=0)return [];
    const rim=rims[round%48<24 ? 0 : (1+Math.floor(round/48))%Math.min(4,rims.length)];
    const angle=rim.angle;
    const alongX=Math.abs(Math.cos(angle))>Math.abs(Math.sin(angle));
    const ratio=[0.75,1.5,3.8,0.35,4.8][Math.floor(round/12)%5];
    const normal=Math.max(ORIGINAL_DECO_MIN_SCALE,shape.extent*0.0045*0.66**(round%12));
    const sx=Math.max(ORIGINAL_DECO_MIN_SCALE,normal*(alongX?ratio:1));
    const sy=Math.max(ORIGINAL_DECO_MIN_SCALE,normal*(alongX?1:ratio));
    const localAngle=Math.atan2(sy*Math.sin(angle),sx*Math.cos(angle));
    const span=rim.length*Math.hypot(sx*Math.cos(angle),sy*Math.sin(angle));
    const candidates:{p:Pose;gain:number}[]=[];
    const phase=round*0.61803398875%1;
    for(const edge of edges){
      const cos=Math.cos(edge.angle),sin=Math.sin(edge.angle);
      const count=Math.max(1,Math.ceil(edge.len/(span*0.80)));
      for(let j=0;j<count;j++){
        const along=Math.min(Math.max(span*0.51,(j+0.25+phase*0.5)*edge.len/count),edge.len-span*0.51);
        const inset=round<24 ? 0.0009+0.0003*(round%3) : 0.0001+0.00015*(round%5);
        const pos={x:edge.a.x+cos*along-sin*inset,y:edge.a.y+sin*along+cos*inset};
        const p=place(rim.m,pos,sx,sy,edge.angle-localAngle,rim.pivot);
        if(!contained(p,shape))continue;
        const gain=score(p,grid,cells,white,threshold);
        if(gain>=Math.max(2,12-Math.floor(round/6)))candidates.push({p,gain});
      }
    }
    candidates.sort((a,b)=>b.gain-a.gain);
    return candidates.slice(0,Math.min(room,64)).map(c=>c.p);
  };
}

// Failed groups are retried in halves, so one exposed coloured core cannot
// exclude every other edge. Interleave general repairs after the first wave.
export function bandSearch(shape:Shape,pool:Material[],grid:Grid,white:boolean,threshold:number){
  const plan=edgePlanner(shape,pool,grid,white,threshold);
  let round=0;
  const retry:Pose[][]=[];
  let previous:Pose[]|undefined;
  let base:Pose[]|undefined;
  return (stack:Pose[],cells:Uint8Array,seed:number,cap:number)=>{
    const room=cap-stack.length;
    if(room<=0)return null;
    if(base===stack && previous && previous.length>1 && retry.length<6){
      const mid=Math.ceil(previous.length/2);
      retry.push(previous.slice(mid),previous.slice(0,mid));
    }
    previous=undefined;
    if(seed%4===3 || (round>=12 && seed%2===1))return null;
    const group=retry.pop()??plan(cells,round++,room);
    if(!group.length)return null;
    previous=group.slice(0,room);
    base=stack;
    return [...previous,...stack];
  };
}

// Once only isolated outer samples remain, snap the support line as close to
// the polygon as editor rounding permits. Slide parallel to the edge to find
// a legal rounded translation instead of moving the hull outside the target.
export function finishRim(
  shape:Shape,
  pool:Material[],
  grid:Grid,
  cells:Uint8Array,
  threshold:number,
  room:number,
  round:number,
  white=false,
  existing?:readonly Pose[],
  cyanLimit=0
){
  const rims=findRims(pool,white,threshold);
  if(!rims.length || room<=0)return [];
  const rim=rims[round%Math.min(3,rims.length)];
  const edges=sides(shape);
  const existingKeys=new Set<string>(existing?existing.map(poseKey):[]);
  const limit=Math.min(room,96);
  const alongX=Math.abs(Math.cos(rim.angle))>0.7;
  const rgba=new Float64Array(4);
  const whiteChroma=Math.max(8,threshold);
  const useTight=round%4>=2;
  const wideFactor=[4.5,3.0,1.8,1.0][round%4];
  const insetBase=white?0.0002:0.00012;
  const group:Pose[]=[];
  const last=new Map<number,number[]>();
  for(let i=0;i<cells.length && group.length<limit;i++){
    if(cells[i]!==1)continue;
    const x=grid.x+(i%grid.width+0.5)*grid.step,y=grid.y+(Math.floor(i/grid.width)+0.5)*grid.step;
    for(let j=0;j<edges.length;j++){
      const edge=edges[j],c=Math.cos(edge.angle),s=Math.sin(edge.angle);
      const dist=(y-edge.a.y)*c-(x-edge.a.x)*s;
      if(dist<0||dist>2*grid.step)continue;
      const along=(x-edge.a.x)*c+(y-edge.a.y)*s;
      if(along<0 || along>edge.len)continue;
      const thin=useTight
        ? ORIGINAL_DECO_MIN_SCALE
        : Math.max(ORIGINAL_DECO_MIN_SCALE,Math.min(dist/Math.max(1.05,rim.solidOffset*1.08),shape.extent*0.002));
      const wide=Math.min(thin*4.9,Math.max(ORIGINAL_DECO_MIN_SCALE,thin*wideFactor));
      const sx=alongX?wide:thin;
      const sy=alongX?thin:wide;
      const angle=Math.atan2(sy*Math.sin(rim.angle),sx*Math.cos(rim.angle));
      const span=rim.length*wide*0.76;
      const used=last.get(j)??[];
      if(used.some(u=>Math.abs(u-along)<span/2))break;
      let best:Pose|undefined,bestAlpha=0,closest=Infinity;
      for(let k=0;k<26;k++){
        const offset=along+span*((k*0.61803398875+round*0.37)%1-0.5);
        const pos={x:edge.a.x+offset*c-insetBase*s,y:edge.a.y+offset*s+insetBase*c};
        const p=place(rim.m,pos,sx,sy,edge.angle-angle,rim.pivot);
        const key=poseKey(p);
        if(existingKeys.has(key))continue;
        const u=p.x+rim.pivot.x*sx*p.cos-rim.pivot.y*sy*p.sin;
        const v=p.y+rim.pivot.x*sx*p.sin+rim.pivot.y*sy*p.cos;
        const inset=(v-edge.a.y)*c-(u-edge.a.x)*s;
        if(inset<0 || inset>=dist || !contained(p,shape))continue;
        const dx=x-p.x,dy=y-p.y;
        sample(rim.m,(dx*p.cos+dy*p.sin)/p.sx-rim.m.originX-0.5,
          (dy*p.cos-dx*p.sin)/p.sy-rim.m.originY-0.5,rgba);
        if(rgba[3]<200)continue;
        if(white && cyanLimit>0 && (Math.min(rgba[1],rgba[2])-rgba[0])*rgba[3]>cyanLimit*255)continue;
        const lo=Math.min(rgba[0],rgba[1],rgba[2]),hi=Math.max(rgba[0],rgba[1],rgba[2]);
        const err=white?255-lo:hi;
        if(err>threshold || (white && hi-lo>whiteChroma))continue;
        if(score(p,grid,cells,white,threshold,cyanLimit)<=0)continue;
        const isSolid=rgba[3]>=245;
        const bestSolid=bestAlpha>=245;
        if((isSolid && !bestSolid) || (isSolid===bestSolid && (inset<closest || (inset===closest && rgba[3]>bestAlpha)))){
          best=p;bestAlpha=rgba[3];closest=inset;
        }
      }
      if(best){
        existingKeys.add(poseKey(best));
        group.push(best);
        used.push(along);last.set(j,used);
      }
      break;
    }
  }
  return group;
}

export function rimFinisher(
  shape:Shape,
  pool:Material[],
  grid:Grid,
  white:boolean,
  threshold:number,
  cyanLimit=0
){
  let round=0;
  const retry:Pose[][]=[];
  let previous:Pose[]|undefined;
  let base:Pose[]|undefined;
  return {
    hasPending(){
      return retry.length>0 || (previous!==undefined && previous.length>1);
    },
    next(stack:Pose[],cells:Uint8Array,cap:number):Pose[]|null{
      const room=cap-stack.length;
      if(room<=0)return null;
      if(base===stack && previous && previous.length>1 && retry.length<10){
        const mid=Math.ceil(previous.length/2);
        retry.push(previous.slice(mid),previous.slice(0,mid));
      }
      previous=undefined;
      const group=retry.pop()??finishRim(shape,pool,grid,cells,threshold,room,round++,white,stack,cyanLimit);
      if(!group.length)return null;
      previous=group.slice(0,room);
      base=stack;
      return [...previous,...stack];
    }
  };
}

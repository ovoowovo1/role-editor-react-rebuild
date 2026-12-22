import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained,place,footprint } from './compositor';
import type { Grid,Material,Pose,Shape } from './types';

// Paint from the perimeter toward each pocket. Adjacent spokes overlap so
// each incoming translucent body is behind the white rim of the next turn.
export function whiteFan(shape:Shape,m:Material,cap:number,seed:number,minScale=ORIGINAL_DECO_MIN_SCALE):Pose[]{
  const stack:Pose[]=[];
  if(cap<1)return stack;
  const floorScale=Math.max(ORIGINAL_DECO_MIN_SCALE,minScale);
  const pockets=shape.foci?.length?shape.foci:[{focus:shape.focus,radius:shape.radius}];
  const steps=seed>=12?38:Math.floor(seed/3)%4<2?24:32;
  const spacing=[0.014,0.009,0.005][seed%3];
  const taper=seed>=12?0.62:1;
  const width=Math.max(0.013,0.55/steps);
  const depth=taper*0.076;
  const phase=seed*2.399963;
  const twist=[0.3,-0.3,0.72,-0.72][Math.floor(seed/3)%4];
  for(let pIdx=0;pIdx<pockets.length && stack.length<cap;pIdx++){
    const pocket=pockets[pIdx];
    if(pocket.radius<=0)continue;
    let maxR=0;
    for(const v of shape.polygon){
      const d=Math.hypot(v.x-pocket.focus.x,v.y-pocket.focus.y);
      if(d>maxR)maxR=d;
    }
    const pocketLimit=stack.length+Math.ceil((cap-stack.length)/(pockets.length-pIdx));
    let missStreak=0;
    for(let r=pocket.radius*0.86;r<=maxR && stack.length<pocketLimit;r*=1+spacing*taper){
      // Keep the first spokes inside the pocket. Skipping small rings exposes
      // the cyan body of every subsequent stroke to the screening pass.
      const sx=Math.max(floorScale,r*depth),sy=Math.max(floorScale,r*width);
      let added=0;
      for(let j=0;j<steps;j++){
        const a=phase+j*2*Math.PI/steps+Math.log(r)*twist;
        const c=Math.cos(a),s=Math.sin(a);
        const at={x:pocket.focus.x+r*c,y:pocket.focus.y+r*s};
        const q=place(m,at,sx,sy,a+Math.PI+Math.atan(0.16*sx/sy),{x:-5.5,y:0});
        if(!contained(q,shape))continue;
        stack.push(q);
        added++;
        if(stack.length===pocketLimit)break;
      }
      if(!added){
        if(++missStreak>=4)break;
      }else missStreak=0;
    }
  }
  return stack.reverse();
}

// Accumulate the visible cyan contribution front-to-back, discarding a whole
// stroke before it can expose its coloured body. Verify the survivors again
// with the editor compositor, which rounds each channel after every layer.
export function screenFan(stack:Pose[],grid:Grid,limit:number){
  const opaque=new Float32Array(grid.zone.length);
  const debt=new Float32Array(grid.zone.length);
  const out:Pose[]=[];
  const indices:number[]=[],alpha:number[]=[],cyan:number[]=[];
  for(let n=stack.length-1;n>=0;n--){
    const pose=stack[n];
    let reject=false;
    indices.length=0;alpha.length=0;cyan.length=0;
    footprint(pose,grid,(i,c)=>{
      if(reject||grid.zone[i]!==1)return;
      const remain=1-opaque[i];
      const a=remain*c[3]/255;
      const cost=debt[i]+a*Math.max(0,Math.min(c[1],c[2])-c[0]);
      if(cost>limit){reject=true;return;}
      indices.push(i);alpha.push(1-remain+a);cyan.push(cost);
    },undefined,opaque);
    if(reject||!indices.length)continue;
    for(let i=0;i<indices.length;i++){
      opaque[indices[i]]=alpha[i]>.9999?1:alpha[i];
      debt[indices[i]]=cyan[i];
    }
    out.push(pose);
  }
  return out.reverse();
}

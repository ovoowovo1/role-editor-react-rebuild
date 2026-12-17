import {composite,contained,place,toWorld} from './compositor';
import {randomSource,transformed} from './layoutGenerator';
import {measure} from './qualityValidator';
import type {Shape,Pose,Checkpoint,Material} from './types';

export type EditRank=(features:number[])=>number;
export function neuralEditRank(model:{mean:number[];std:number[];weights:(number[]|number[][])[]}):EditRank{
  const {mean,std,weights}=model;
  return features=>{
    let v=features.map((x,i)=>(x-mean[i])/std[i]);
    for(let k=0;k<weights.length;k+=2){
      const matrix=weights[k] as number[][],bias=weights[k+1] as number[];
      v=matrix.map((row,i)=>{
        const dot=row.reduce((z,w,j)=>z+w*v[j],bias[i]);
        return k+2===weights.length?dot:Math.max(0,dot);
      });
    }
    return v[0];
  };
}

// Compare rankers on exactly the same perturbations. Ranking cannot
// bypass the editor's full post-composite verification.
export async function editTrials(stack:Pose[],shape:Shape,pool:Material[],limit:number,tick:Checkpoint,seed:number,
  rank:EditRank){
  const rng=randomSource(seed),g=shape.grid,buf=new Uint8Array(g.zone.length*4);
  const metrics=(s:Pose[])=>measure(composite(s,g,buf.fill(0)),g,limit);
  const initial=metrics(stack);
  const picks:{trial:Pose[];score:number;geo:number}[]=[];
  for(let i=0;i<72;i++){
    const trial=stack.slice(),j=Math.floor(rng()*Math.min(14,stack.length)),mode=i%3;
    const p=stack[j],s=0.93+rng()*0.13;
    if(mode===0)trial[j]=transformed(p,(rng()-0.5)*g.step*3,(rng()-0.5)*g.step*3,rng()*0.16-0.08,s);
    if(mode===1){
      const m=pool[Math.floor(rng()*Math.min(6,pool.length))];
      trial[j]=place(m,toWorld(p,p.m.core),p.sx*s,p.sy*s,p.deg*Math.PI/180);
    }
    if(mode===2){
      const k=(j+1)%stack.length;
      trial[j]=stack[k];trial[k]=transformed(p,0,0,rng()*0.1-0.05,s);
    }
    if(!contained(trial[mode===2?(j+1)%stack.length:j],shape))continue;
    const r=metrics(trial),geo=r.coveredRatio-initial.coveredRatio;
    if(r.leakSamples>initial.leakSamples||r.spillSamples)continue;
    const f=[geo,r.leakRatio-initial.leakRatio,0,r.coveredRatio,initial.coveredRatio,
      mode,j%3,s,Math.sqrt(Math.abs(p.sx/p.sy))];
    picks.push({trial,score:rank(f),geo});
    const pause=tick('optimize',1);if(pause)await pause;
  }
  return picks;
}

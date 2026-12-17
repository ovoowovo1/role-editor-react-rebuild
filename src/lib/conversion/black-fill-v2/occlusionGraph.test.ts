import {describe,it,expect} from 'vitest';
import {depths,link} from './occlusionGraph';
import {trainedRanker} from './ranker';
import type {Stamp} from './occlusionPlanner';
import type {Pose} from './types';

const bits=(n:number)=>Int32Array.of(n);
const node=(solid:number,tint:number):Stamp=>({
  pose:{} as Pose,solid:bits(solid),tint:bits(tint),words:bits(0),area:1,inward:1
});

describe('V4 reverse occlusion graph',()=>{
  it('allows two parents to hide one core and one parent to seal two branches',async()=>{
    const list=[node(2,1),node(4,1),node(8,6),node(16,8),node(32,8)];
    expect([...await depths(list,bits(1),3,()=>undefined)]).toEqual([1,1,2,3,3]);
    expect([...await depths(list,bits(1),2,()=>undefined)]).toEqual([1,1,2,0,0]);
    expect(link(list[2],bits(2),bits(8))).toEqual({gain:1,boundary:1,paid:1,debt:1});
    expect(link(list[2],bits(6),bits(8)).debt).toBe(0);
  });
  it('cannot bootstrap a cycle without a valid closing stroke',async()=>{
    expect([...await depths([node(2,4),node(4,2)],bits(1),25,()=>undefined)]).toEqual([0,0]);
  });
  it('scores small feasible strokes without invalid values',()=>{
    expect(Number.isFinite(trainedRanker([0.0001,0.5,0.1,0.2,1,0.8,1,0.1,0.0002]))).toBe(true);
  });
});

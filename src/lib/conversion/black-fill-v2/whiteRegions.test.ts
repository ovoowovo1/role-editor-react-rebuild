import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {filterPartOptionsByCamp} from '../../../mock/options';
import {decodePngFile} from '../../../test/blackFillAudit';
import {describe as material} from './materialGeometry';
import {analyzeShape} from './shapeAnalysis';
import {contained,toWorld} from './compositor';
import {concaveLayout} from './whiteLayout';
import {cornersOf,localRegion} from './whiteRegions';
import {planes} from './thirdOptimize';
import type {FillRequest} from './types';

const fixture=JSON.parse(readFileSync('src/lib/conversion/black-fill-v2/fixtures/thirdWhiteConcaveCleanupSeed.json','utf8'));
const atlas=decodePngFile('public/assets/gaf/decorations.png');
const shape=analyzeShape(fixture.draft,60)!;
describe('U-shaped white fill',()=>{
  for(const camp of ['royal','third'] as const){
    it(camp+' seeds both arms without bridging the notch',()=>{
      const parts=filterPartOptionsByCamp('deco',camp);
      const req:FillRequest={draft:fixture.draft,atlas,parts,whiteCamp:camp,options:fixture.options};
      const m=material(parts.find(p=>p.code===(camp==='royal'?'royal_deco_47':'third_deco_45'))!,req,0)!;
      const polygon=cornersOf(shape);
      expect(planes(shape)).toEqual([]);
      expect(polygon).toHaveLength(8);
      const stack=concaveLayout(shape,m);
      expect(stack.length).toBeGreaterThan(999);
      expect(stack.length).toBeLessThanOrEqual(2048);
      expect(stack.some(p=>p.y<0&&p.x<-5)).toBe(true);
      expect(stack.some(p=>p.y<0&&p.x>4)).toBe(true);
      expect(stack.every(p=>contained(p,shape))).toBe(true);
      for(let i=0;i<stack.length;i+=67){
        const p=stack[i],region=localRegion(p,polygon);
        expect(region.length).toBe(polygon.length);
        for(const h of m.hull){
          const v=toWorld(p,h);
          expect(region.every(([x,y,d])=>v.x*x+v.y*y<=d+1e-6)).toBe(true);
        }
      }
    });
  }
});

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { pocketRequest } from './pocketFixture';
import { analyzeShape, makeGrid } from './shapeAnalysis';
import { solveWhiteFill } from './whiteFill';

it.skipIf(!process.env.POCKET_VERSION).each([1,2,3,4,5])('pocket offset %i', async seed => {
  const version = process.env.POCKET_VERSION!;
  expect(version).toMatch(/^[a-zA-Z0-9_-]+$/);
  mkdirSync('reports/pockets', { recursive: true });
  const output = `reports/pockets/${version}-${seed}.jsonl`;
  writeFileSync(output, '');
  const atlas = decodePngFile('public/assets/gaf/decorations.png');
  const parts = filterPartOptionsByCamp('deco','third');
  const all = analyzeShape(pocketRequest(atlas,parts,'D').draft,60)!;
  const common = makeGrid(all.polygon,all.dumps!,Math.max(all.extent/1280,Math.min(1/12,all.extent/320)));
  for (const group of 'ABCD') {
    const request = pocketRequest(atlas,parts,group);
    const shape = analyzeShape(request.draft,60)!;
    const grid = makeGrid(shape.polygon,shape.dumps!,common.step);
    let layouts = 0;
    let cells: Uint8Array | undefined;
    const start = performance.now();
    const best = await solveWhiteFill({...request,mode:'search',searchOffset:seed},{
      stop:()=>performance.now()-start>=30000,
      onProgress:p=>{layouts=p.layouts; if(p.diagnostic) cells=p.diagnostic.cells.slice();},
    });
    const ms = Math.round(performance.now()-start);
    expect(best).toBeTruthy();
    expect(cells?.length).toBe(common.zone.length);
    const count = (value:number)=>common.zone.reduce((n,z,i)=>n+Number(z===1 && cells![i]===value),0);
    expect(best!.spillSamples).toBe(0);
    expect(best!.decorations.length).toBeLessThanOrEqual(500);
    appendFileSync(output,JSON.stringify({group,seed,ms,layouts,rate:Math.round(layouts*1000/ms),
      layers:best!.decorations.length,total:grid.total,coverage:best!.coveredRatio,leak:best!.leakRatio,
      spill:best!.spillSamples,commonTotal:common.total,commonWhite:count(2)/common.total,commonLeak:count(4)/common.total})+'\n');
  }
},180000);

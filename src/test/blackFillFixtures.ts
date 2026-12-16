import type { BlackAreaFillDraft } from '../types/blackAreaFill';
import type { PinOutlineDraft } from '../types/pinOutline';
import hat from '../lib/conversion/black-fill-v2/fixtures/hat.json';
import egg from '../lib/conversion/black-fill-v2/fixtures/egg.json';

export function outline(points: number[][], prefix = 'p'): PinOutlineDraft {
  return {pins:points.map(([x,y],i)=>({id:prefix+i,x,y})),edgesByPinId:{},selectedPinId:null,selectedEdgePinId:null};
}

// Only geometry goes into the solver. The original decoration lists are never fixtures.
export function referenceDraft(key: 'hat'|'egg'): BlackAreaFillDraft {
  const data=key==='hat'?hat:egg;
  return {target:outline(data.target,'t'),dump:outline(data.dump,'d'),activeZone:'target'};
}

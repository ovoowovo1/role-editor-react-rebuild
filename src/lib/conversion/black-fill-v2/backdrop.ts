import { getInsertVirtualIndex, settingsForScope, type InsertDraftSettings } from '../../editor/editorInsertSettings';
import { descendantLayerIdsForGroup } from '../../editor/groupTree';
import { layerIdsForRole } from '../../editor/layerOrdering';
import type { RoleDocument } from '../../../types/role';
import { rasterizeOptionToRgba } from '../decorationRaster';
import { footprint } from './compositor';
import type { Checkpoint, FillRequest, Grid, Sprite } from './types';

/** Only visible decorations underneath the insertion point can show through.
 * A replaced group must not contribute its own old black pixels. */
export function decorationsBelow(role: RoleDocument, settings: InsertDraftSettings, replace: string | null) {
  const groups = role.groups ?? [];
  const removed = new Set(replace ? descendantLayerIdsForGroup(groups,replace) : []);
  const order = layerIdsForRole(role);
  const first = order.findIndex(id=>removed.has(id));
  const index = first >= 0 ? first : getInsertVirtualIndex(role,settingsForScope(settings,settings.scopes.mergeBatch));
  const below = new Set(order.slice(index));
  for (const group of groups) if (group.visible === false) {
    for (const id of descendantLayerIdsForGroup(groups,group.id)) below.delete(id);
  }
  return role.decorations.filter(d=>below.has(d.id) && !removed.has(d.id) && d.visible && d.opacity>0);
}

/** Premultiplied colour contrast that will remain at each sample if a proposed
 * black stack is transparent. This is not permission to paint outside target. */
export async function backdrop(request:FillRequest,g:Grid,tick:Checkpoint) {
  if(!request.underlay?.length)return undefined;
  const options=new Map(request.parts.map(p=>[p.code,p]));
  const rgb=new Float32Array(g.zone.length*3);
  const cache=new Map<string,Sprite>();
  for(const d of request.underlay.slice().reverse()) {
    const option=options.get(d.code);
    if(!option || !d.scaleX || !d.scaleY || !d.visible)continue;
    const m=cache.get(d.code)??rasterizeOptionToRgba(option,request.atlas);
    if(!m)continue;
    cache.set(d.code,m);
    const theta=d.rotation*Math.PI/180;
    footprint({m,x:d.x,y:d.y,sx:d.scaleX,sy:d.scaleY,cos:Math.cos(theta),sin:Math.sin(theta),deg:d.rotation},g,(i,c)=>{
      const a=c[3]*d.opacity/255;
      for(let k=0;k<3;k++)rgb[3*i+k]=rgb[3*i+k]*(1-a)+a*c[k];
    });
    const pause=tick('analyze');if(pause)await pause;
  }
  const contrast=new Float32Array(g.zone.length);
  for(let i=0;i<contrast.length;i++)if(g.zone[i]===1){
    const r=rgb[i*3],green=rgb[i*3+1],b=rgb[i*3+2];
    const hi=Math.max(r,green,b),lo=Math.min(r,green,b);
    contrast[i]=Math.max(hi-lo,hi-request.options.blackThreshold,0)/255;
  }
  return contrast;
}

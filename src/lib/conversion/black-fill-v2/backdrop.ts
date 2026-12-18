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
  const index = first >= 0 ? first : groups.some(group=>group.id===replace) ? 0 : getInsertVirtualIndex(role,settingsForScope(settings,settings.scopes.mergeBatch));
  const below = new Set(order.slice(index));
  for (const group of groups) if (group.visible === false) {
    for (const id of descendantLayerIdsForGroup(groups,group.id)) below.delete(id);
  }
  const byId=new Map(role.decorations.map(d=>[d.id,d]));
  return order.flatMap(id=>{
    const d=byId.get(id);
    return d&&below.has(id)&&!removed.has(id)&&d.visible&&d.opacity>0?[d]:[];
  });
}

/** Premultiplied colour contrast that will remain at each sample if a proposed
 * black stack is transparent. This is not permission to paint outside target. */
export async function backdropPixels(request:Pick<FillRequest,'underlay'|'parts'|'atlas'>,g:Grid,tick:Checkpoint) {
  if(!request.underlay?.length)return undefined;
  const options=new Map(request.parts.map(p=>[p.code,p]));
  const rgba=new Float32Array(g.zone.length*4);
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
      for(let k=0;k<3;k++)rgba[4*i+k]=rgba[4*i+k]*(1-a)+a*c[k];
      rgba[4*i+3]=rgba[4*i+3]*(1-a)+255*a;
    });
    const pause=tick('analyze');if(pause)await pause;
  }
  return rgba;
}

export async function backdrop(request:FillRequest,g:Grid,tick:Checkpoint) {
  const rgba=await backdropPixels(request,g,tick);
  if(!rgba)return undefined;
  const contrast=new Float32Array(g.zone.length);
  for(let i=0;i<contrast.length;i++)if(g.zone[i]===1){
    const r=rgba[i*4],green=rgba[i*4+1],b=rgba[i*4+2];
    const hi=Math.max(r,green,b),lo=Math.min(r,green,b);
    contrast[i]=Math.max(hi-lo,hi-request.options.blackThreshold,0)/255;
  }
  return contrast;
}

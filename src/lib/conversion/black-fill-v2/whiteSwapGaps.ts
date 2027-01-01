import type { ThirdBackend } from './thirdGpu';
import { common } from './thirdShaders';
import type { Grid } from './types';

// Integer reductions use the same traversal and stable ordering on CPU and GPU.
const gapsShader =
  common +
  /* wgsl */ `
@compute @workgroup_size(64)
fn whiteGaps(@builtin(global_invocation_id) id:vec3u){
  let side=u32(params.stride);
  let w=u32(params.width);let h=u32(params.height);
  let cols=(w+side-1u)/side;
  let x0=(id.x%cols)*side;let y0=(id.x/cols)*side;
  if(y0>=h){return;}
  var sx=0u;var sy=0u;var count=0u;var edge=0u;
  for(var y=y0;y<min(y0+side,h);y++){
    for(var x=x0;x<min(x0+side,w);x++){
      let i=y*w+x;
      if(i%3u!=0u||getByte(i)!=1u||getByte(i+w*h)==2u){continue;}
      sx+=x-x0;sy+=y-y0;count++;
      if(x==0u||y==0u||x+1u==w||y+1u==h||
         getByte(i-1u)!=1u||getByte(i+1u)!=1u||getByte(i-w)!=1u||getByte(i+w)!=1u){edge=1u;}
    }
  }
  let k=id.x*4u;
  atomicStore(&result[k],sx);atomicStore(&result[k+1u],sy);
  atomicStore(&result[k+2u],count);atomicStore(&result[k+3u],edge);
}`;

export async function swapGaps(g: Grid, cells: Uint8Array, backend?: ThirdBackend) {
  const { width: w, height: h, zone } = g;
  const side = Math.max(1, Math.round(0.55 / g.step)),
    cols = Math.ceil(w / side);
  const tiles = cols * Math.ceil(h / side);
  let bins: Uint32Array | null = null;
  if (backend && tiles <= 65535 * 64) {
    const raster = new Uint8Array(zone.length * 2);
    raster.set(zone);
    raster.set(cells, zone.length);
    const empty = new Float32Array(6);
    bins = await backend.dispatch(d =>
      d.run(gapsShader, [['whiteGaps', Math.ceil(tiles / 64)]], empty, empty, raster, [0, 0, g.step, w, h, 0, side, 0, 0], tiles * 4)
    );
  }
  if (!bins) {
    bins = new Uint32Array(tiles * 4);
    for (let i = 0; i < cells.length; i += 3) {
      if (zone[i] !== 1 || cells[i] === 2) continue;
      const x = i % w,
        y = Math.floor(i / w);
      const k = 4 * (Math.floor(y / side) * cols + Math.floor(x / side));
      bins[k] += x % side;
      bins[k + 1] += y % side;
      bins[k + 2]++;
      if (!x || !y || x + 1 === w || y + 1 === h || zone[i - 1] !== 1 || zone[i + 1] !== 1 || zone[i - w] !== 1 || zone[i + w] !== 1) bins[k + 3] = 1;
    }
  }
  const gaps = [];
  for (let i = 0; i < tiles; i++) {
    const k = i * 4,
      count = bins[k + 2];
    if (count)
      gaps.push({
        x: g.x + ((i % cols) * side + bins[k] / count + 0.5) * g.step,
        y: g.y + (Math.floor(i / cols) * side + bins[k + 1] / count + 0.5) * g.step,
        count,
        edge: !!bins[k + 3]
      });
  }
  return gaps.sort((a, b) => b.count - a.count);
}

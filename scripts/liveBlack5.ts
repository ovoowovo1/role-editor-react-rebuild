import { build } from 'esbuild';
import { decodePngFile } from '../src/test/blackFillAudit';
import { filterPartOptionsByCamp } from '../src/mock/options';
import fs from 'node:fs';
import { chromium } from 'playwright';
const dir = 'reports/black-fill-visuals/V5-data/',
  stage = process.argv[2] || 'a';
const shard = Number(process.argv[3] || 20);
const dist = dir + 'node_modules/onnxruntime-web/dist/';
const source = fs.readFileSync('scripts/black5.ts', 'utf8');
const src =
  source.slice(0, source.indexOf('const root=')).replace(/^import .*from '(node:.*|.*blackFillAudit)';/gm, '') +
  `window.replay=async({width,height,raw,parts,oldWeights,human,groups,family,shard})=>{
const old=neuralEditRank(oldWeights),atlas={width,height,rgba:Uint8Array.from(atob(raw),c=>c.charCodeAt(0))};` +
  source.slice(source.indexOf('const options='), source.indexOf('const [name,')) +
  'const formal=false,seed=shard;' +
  source.slice(source.indexOf('const N='), source.indexOf('function incremental')).replace('Buffer.alloc', 'new Uint8Array') +
  `
ort.env.wasm.numThreads=1;
const session=await ort.InferenceSession.create('/model',{executionProviders:['wasm']});
const records=[];
for(const [id,meta] of groups.entries()){
 const r=randomSource(Math.imul(meta.token,2654435761)>>>0);
 let {draft,stack}=augment(r,family);
 const shape=analyzeShape(draft,60);
 const validate=await validator(shape,{...request,draft},tick);
 let ref=await validate(stack);
 if(id%32===31){
  const p=await contourFit(stack,shape,32,tick,async()=>{},1,15,meta.token);
  const q=await validate(p);
  if(q&&noExtraArtifacts(ref.result,q.result)&&q.result.coveredRatio>ref.result.coveredRatio){stack=p;ref=q;}
 }
 if(ref.result.coveredRatio!==meta.cov)throw Error('Replay mismatch '+id);
 const begin=performance.now();
 const rows=batch(stack,shape,r);
 const gen=performance.now()-begin;
 const record={gen};
 for(const key of id%2?['geo','cnn']:['cnn','geo']){
  const t=performance.now();
  const scores=key==='geo'?rows.map(q=>q.f[0]-4*(q.f[1]+q.f[2])):
    (await session.run({image:new ort.Tensor('float32',Float32Array.from(buf.subarray(0,40*N),v=>v/255),[1,40,128,128]),
    features:new ort.Tensor('float32',new Float32Array(rows.flatMap(q=>q.f.slice(0,15))),[1,32,15])})).score.data;
  const order=rows.map((_,i)=>i).sort((a,b)=>scores[b]-scores[a]);
  let best=0,values=[];
  for(const k of order.slice(0,8)){
   const v=await validate(rows[k].s);
   if(v&&noExtraArtifacts(ref.result,v.result))best=Math.max(best,100*(v.result.coveredRatio-ref.result.coveredRatio));
   values.push([gen+performance.now()-t,best]);
  }
  record[key]=values;
 }
 if(id)records.push(record);
}
return records;}`;
const code = (
  await build({
    stdin: { contents: src, loader: 'ts', resolveDir: process.cwd() + '/scripts' },
    write: false,
    bundle: true
  })
).outputFiles[0].text;
const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const json = (f: string) => JSON.parse(fs.readFileSync(dir + f + '.json', 'utf8'));
const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe'
});
try {
  const page = await browser.newPage();
  page.on('pageerror', console.error);
  await page.route('**/*', async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!file)
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><script src="/ort.wasm.min.js"></script>'
      });
    if (file === 'model') return route.fulfill({ path: dir + stage + '-rank.onnx' });
    if (/^ort[.\w-]+\.(m?js|wasm)$/.test(file))
      return route.fulfill({
        path: dist + file,
        contentType: file.endsWith('wasm') ? 'application/wasm' : 'application/javascript'
      });
    return route.abort();
  });
  await page.goto('http://localhost/');

  await page.addScriptTag({ content: code });
  const rows = await page.evaluate((args: any) => (window as any).replay(args), {
    parts,
    width: atlas.width,
    height: atlas.height,
    raw: Buffer.from(atlas.rgba).toString('base64'),
    family: json('seed5'),
    oldWeights: json('../V42/edits-model'),
    human: json('../V42/human5'),
    shard,
    groups: json('test' + shard).slice(0, 65)
  });
  const mean = (fn: any) => rows.reduce((s: number, r: any) => s + fn(r), 0) / rows.length;
  const summary: any = { n: rows.length };
  for (const name of ['geo', 'cnn']) {
    summary[name] = {
      gen: mean((r: any) => r.gen),
      first: mean((r: any) => r[name][0][0]),
      ms: mean((r: any) => r[name][7][0]),
      fixed8: mean((r: any) => r[name][7][1]),
      timed200: mean((r: any) => Math.max(0, ...r[name].map(([t, g]: number[]) => (t <= 200 ? g : 0))))
    };
  }
  console.log(summary);
  fs.writeFileSync(dir + stage + (shard === 20 ? '' : '-' + shard) + '-live.json', JSON.stringify({ summary, rows }));
} finally {
  await browser.close();
}

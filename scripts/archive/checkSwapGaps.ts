import { build } from 'vite';
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
const root = 'reports/swap-check';
await build({
  configFile: false,
  publicDir: false,
  logLevel: 'error',
  build: { outDir: root, rollupOptions: { input: 'virtual:check', output: { entryFileNames: 'test.js' } } },
  plugins: [
    {
      name: 'white-gap-parity',
      resolveId(id) {
        if (id === 'virtual:check') return process.cwd() + '/check-entry.ts';
      },
      load(id) {
        if (id.endsWith('/check-entry.ts'))
          return `
    import {swapGaps} from './src/lib/conversion/black-fill-v2/whiteSwapGaps';
    import {ThirdBackend} from './src/lib/conversion/black-fill-v2/thirdGpu';
    import {batchDelta} from './src/lib/conversion/black-fill-v2/whiteBatch';
    self.onmessage=async()=>{
      let device;
      const backend=new ThirdBackend(s=>device=s);
      for(const w of [13,48,161]){
        const h=37,zone=Uint8Array.from({length:w*h},(_,i)=>i%17===0?3:i%13===0?0:1);
        const grid={width:w,height:h,x:-1,y:-2,step:.05,zone};
        const cells=zone.map((_,i)=>i%7?0:2);
        const cpu=await swapGaps(grid,cells);
        const gpu=await swapGaps(grid,cells,backend);
        if(device!=='webgpu'||JSON.stringify(cpu)!==JSON.stringify(gpu))throw Error('Mismatch '+w+' '+device);
      }
      for(const royal of [false,true]){
        const width=royal?21:15,height=royal?17:23;
        const rgba=new Uint8Array(width*height*4).fill(255);
        for(let i=0;i<width*height;i++)if(i%width<5)rgba[i*4+(royal?2:0)]=0;
        const m={width,height,rgba,originX:royal?-11:-7,originY:royal?-7:-11,
          part:{code:royal?'royal_deco_47':'third_deco_45'}};
        const q={m,x:0,y:0,cos:1,sin:0,sx:.125,sy:.25};
        const front=[q,{...q,x:1}];
        const trial=[{...q,y:.25},{...q,x:1.5}];
        const grid={width:193,height:103,x:-3,y:-3,step:1/32,zone:new Uint8Array(193*103).fill(1)};
        const cpu=await batchDelta(front,trial,grid,3,787);
        const gpu=await batchDelta(front,trial,grid,3,787,backend);
        if(device!=='webgpu'||!cpu.some(Boolean)||String(cpu)!==String(gpu))
          throw Error('Batch mismatch '+cpu+' / '+gpu+' device '+device);
      }
      backend.close();
      self.postMessage('3 grids and 2 batch comparisons passed');
    }
  `;
      }
    }
  ]
});
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  await page.route('**/*', r =>
    r.request().url().endsWith('/test.js')
      ? r.fulfill({ body: readFileSync(root + '/test.js'), contentType: 'text/javascript' })
      : r.fulfill({ body: '<!doctype html>', contentType: 'text/html' })
  );
  await page.goto('https://swap.test/');
  console.log(
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const w = new Worker('/test.js', { type: 'module' });
          w.onerror = e => reject(Error(e.message));
          w.onmessage = e => resolve(e.data);
          w.postMessage({});
        })
    )
  );
} finally {
  await browser.close();
}

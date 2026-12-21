import type { PrecisionControlMode, PrecisionOutput } from '../../workers/precisionFill.worker';
import type { FillResponse } from '../../workers/blackAreaFill.worker';
import { PreviewGate } from './black-fill-v2/previewProof';
import type { DecorationLayer } from '../../types/role';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';

export interface FillSession {
  cancel(): void;
  stopAndApply(): BlackFillV2Result | null;
  setMode?(mode: PrecisionControlMode): void;
  setCompactDropBudget?(maxDropRatio: number): void;
  setPaused?(paused: boolean): void;
}

export interface PrecisionSessionControl {
  initialMode?: PrecisionControlMode;
  resumeDecorations?: readonly DecorationLayer[];
}

function hasRepairableDefects(result: BlackFillV2Result, targetCoverage: number): boolean {
  return (
    result.leakSamples > 0 ||
    (result.visibleColorSamples ?? 0) > 0 ||
    result.exposedSamples > 0 ||
    result.coveredRatio < targetCoverage
  );
}

function isBetterRepair(candidate: BlackFillV2Result, current: BlackFillV2Result): boolean {
  if (candidate.coveredRatio < current.coveredRatio) return false;
  if (candidate.leakSamples > current.leakSamples) return false;
  const candVisible = candidate.visibleColorSamples ?? candidate.leakSamples;
  const currVisible = current.visibleColorSamples ?? current.leakSamples;
  if (candVisible > currVisible || candidate.exposedSamples > current.exposedSamples) return false;
  return (
    candVisible < currVisible ||
    candidate.leakSamples < current.leakSamples ||
    candidate.exposedSamples < current.exposedSamples ||
    candidate.coveredRatio > current.coveredRatio
  );
}

function resolveSearchWorkerCount(): number {
  const cores =
    typeof navigator === 'object' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 2;
  return Math.max(1, Math.min(4, cores - 2));
}

export function isBetterWhiteResult(
  incoming: BlackFillV2Result,
  current: BlackFillV2Result,
  penalizeColor: boolean,
  isThird = true,
): boolean {
  const scoreOf = (r: BlackFillV2Result) => {
    const denom = Math.max(1e-6, r.coveredRatio + r.leakRatio);
    const purity = r.coveredRatio / denom;
    if (!penalizeColor) {
      return r.coveredRatio * (0.85 + 0.15 * purity) - 0.28 * r.leakRatio;
    }
    const leakW = isThird ? 1.8 : 2.25;
    return r.coveredRatio * (0.6 + 0.4 * purity * purity) - leakW * r.leakRatio
      - (isThird ? 0 : 10 * Math.max(0, r.leakRatio - 0.008));
  };
  const inScore = scoreOf(incoming);
  const curScore = scoreOf(current);
  if (inScore > curScore + 1e-6) return true;
  if (Math.abs(inScore - curScore) <= 1e-6) {
    if (incoming.leakRatio < current.leakRatio) return true;
    if (incoming.decorations.length < current.decorations.length && incoming.coveredRatio >= current.coveredRatio) {
      return true;
    }
  }
  return false;
}

export function startBlackFillV2(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void,
  precisionControl?: PrecisionSessionControl
): FillSession {
  if(request.options.precisionSearch)return startPrecisionSession(request,onProgress,onFailure,precisionControl);
  const workerCount = resolveSearchWorkerCount();
  const penalizeWhiteColor =
    request.whiteCamp === 'third' ? request.options.concentrateCyan !== false : true;
  const searchWorkers: Worker[] = [];
  const workerLayouts = new Array<number>(workerCount).fill(0);
  const workerPasses = new Array<number>(workerCount).fill(0);
  const workerDone = new Array<boolean>(workerCount).fill(false);
  let activeCount = workerCount;
  let failedCount = 0;
  let repairWorker: Worker | null = null;
  let lastProgress: BlackFillV2Progress | null = null;
  let best: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let repairedCoverage = -1;
  let closed = false;
  const gate=(request.experimentalV56||request.experimentalV57)?new PreviewGate(request.options.maxLayerCount??160):null;

  function stopRepair() {
    if (!repairWorker) return;
    repairWorker.terminate();
    repairWorker = null;
  }

  function stopSearchWorkers() {
    for (const w of searchWorkers) w.terminate();
  }

  function cancel() {
    closed = true;
    stopRepair();
    stopSearchWorkers();
  }

  function fail(message: string | null) {
    if (closed) return;
    cancel();
    onFailure(message);
  }

  function totalLayouts(): number {
    let sum = 0;
    for (let i = 0; i < workerLayouts.length; i++) sum += workerLayouts[i];
    return sum;
  }

  function maxPass(): number {
    let m = 0;
    for (let i = 0; i < workerPasses.length; i++) if (workerPasses[i] > m) m = workerPasses[i];
    return m;
  }

  function maybeStartRepair(target: BlackFillV2Result) {
    if (closed) return;
    if (!hasRepairableDefects(target, request.options.targetCoverage)) {
      stopRepair();
      return;
    }
    if (target.coveredRatio < 0.6 && target.decorations.length < 8) return;
    if (repairWorker && target.coveredRatio <= repairedCoverage) return;
    stopRepair();
    repairedCoverage = target.coveredRatio;
    const rw = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
    repairWorker = rw;
    rw.onmessage = ({ data }: MessageEvent<FillResponse>) => {
      if (closed || repairWorker !== rw) return;
      if (data.type === 'error' || data.type === 'done') {
        const candidate = data.type === 'done' ? data.result : null;
        if (!gate && candidate && best && isBetterRepair(candidate, best)) {
          best = candidate;
          if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        }
        stopRepair();
        return;
      }
      const candidate = data.progress.best;
      if (candidate && best && (gate?gate.publish(candidate,data.proof):isBetterRepair(candidate, best))) {
        best = candidate;
        diagnostic = data.progress.diagnostic ?? diagnostic;
        if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        if (!hasRepairableDefects(best, request.options.targetCoverage)) stopRepair();
      }
    };
    rw.onerror = () => {
      if (repairWorker === rw) stopRepair();
    };
    try {
      const rgba = request.atlas.rgba.slice();
      rw.postMessage(
        { ...request, mode: 'repair', seedDecorations: target.decorations, atlas: { ...request.atlas, rgba } },
        [rgba.buffer]
      );
    } catch {
      stopRepair();
    }
  }

  function handleWorkerError(idx: number, message: string | null) {
    if (closed || workerDone[idx]) return;
    workerDone[idx] = true;
    activeCount -= 1;
    failedCount += 1;
    searchWorkers[idx]?.terminate();
    if (failedCount >= workerCount && !best) {
      fail(message);
    } else if (activeCount <= 0) {
      stopRepair();
    }
  }

  try {
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
      searchWorkers.push(w);
      w.onmessage = ({ data }: MessageEvent<FillResponse>) => {
        if (closed || workerDone[i]) return;
        if (data.type === 'error') {
          handleWorkerError(i, data.message);
          return;
        }
        if (data.type === 'done') {
          workerDone[i] = true;
          activeCount -= 1;
          if (data.result && !gate && (!best || (request.whiteCamp ? isBetterWhiteResult(data.result, best, penalizeWhiteColor, request.whiteCamp === 'third') : data.result.coveredRatio > best.coveredRatio || isBetterRepair(data.result, best)))) {
            best = data.result;
          }
          w.terminate();
          if (activeCount <= 0) {
            stopRepair();
            if (!best) fail(null);
          }
          return;
        }
        workerLayouts[i] = data.progress.layouts;
        workerPasses[i] = data.progress.pass;
        const incoming = data.progress.best;
        // White workers rank verified previews by purity + coverage.
        // A cleaner result can replace a higher-coverage dirty frame.
        const accept = incoming && (request.whiteCamp
          ? !best || workerCount === 1 || isBetterWhiteResult(incoming, best, penalizeWhiteColor, request.whiteCamp === 'third')
          : (gate
          ? gate.publish(incoming, data.proof)
          : !best || incoming.coveredRatio > best.coveredRatio || isBetterRepair(incoming, best)));
        if (accept) {
          best = incoming;
          diagnostic = data.progress.diagnostic ?? diagnostic;
          if (!request.whiteCamp) maybeStartRepair(best);
        } else if (!best || (!request.whiteCamp && !gate && workerCount === 1)) {
          diagnostic = data.progress.diagnostic ?? diagnostic;
        }
        lastProgress = {
          ...data.progress,
          layouts: totalLayouts(),
          pass: maxPass(),
          best,
          diagnostic
        };
        onProgress(lastProgress);
      };
      w.onerror = event => handleWorkerError(i, event.message);
      const rgba = request.atlas.rgba.slice();
      w.postMessage(
        { ...request, mode: 'search', searchOffset: i, searchStride: workerCount, atlas: { ...request.atlas, rgba } },
        [rgba.buffer]
      );
    }
  } catch (error) {
    if (searchWorkers.length === 0) {
      cancel();
      throw error;
    }
  }
  return {
    cancel,
    stopAndApply() {
      if (closed || !best) return null;
      cancel();
      return best;
    }
  };
}

function startPrecisionSession(
  request:FillRequest,
  onProgress:(p:BlackFillV2Progress)=>void,
  onFailure:(message:string|null)=>void,
  control?:PrecisionSessionControl
):FillSession{
  const verifier=new Worker(new URL('../../workers/precisionFill.worker.ts',import.meta.url),{type:'module'});
  let closed=false;
  let search:FillSession|undefined;
  let best:BlackFillV2Result|null=null;
  let submitted:BlackFillV2Result|null=null;
  let diagnostic:BlackFillV2Progress['diagnostic'];
  let precision:BlackFillV2Progress['precision'];
  let latest:BlackFillV2Progress={phase:'analyze',pass:0,layouts:0,elapsedMs:0,best:null};
  let currentMode:PrecisionControlMode=control?.initialMode??'coverage';
  let isPaused=false;
  const started=performance.now();
  function stopSearch(){
    search?.cancel();
    search=undefined;
  }
  function startSearchIfNeeded(){
    if(closed || search || isPaused || currentMode==='compact')return;
    if(best && best.coveredRatio>=request.options.targetCoverage)return;
    search=startBlackFillV2({...request,options:{...request.options,precisionSearch:false}},progress=>{
      if(closed)return;
      latest=progress;
      if(progress.best && submitted!==progress.best){
        submitted=progress.best;
        if(request.whiteCamp || !best || submitted.coveredRatio>best.coveredRatio+0.002){
          verifier.postMessage({candidate:submitted});
        }
      }
      publish();
    },fail);
  }
  function cancel(){
    if(closed)return;
    closed=true;
    stopSearch();
    verifier.terminate();
  }
  function fail(message:string|null){
    if(closed)return;
    cancel();
    onFailure(message);
  }
  function publish(){
    const isCompact=currentMode==='compact' || precision?.mode==='compact' ||
      !!(best && best.coveredRatio>=request.options.targetCoverage);
    onProgress({...latest,best,diagnostic,precision,elapsedMs:Math.round(performance.now()-started),
      layouts:latest.layouts+(precision?.attempts??0),
      phase:isCompact?'compact':latest.phase});
  }
  verifier.onerror=e=>fail(e.message);
  verifier.onmessage=({data}:MessageEvent<PrecisionOutput>)=>{
    if(closed)return;
    if('error' in data){fail(data.error);return;}
    precision=data.stats;
    if(precision?.mode==='compact'){
      currentMode='compact';
      stopSearch();
    }
    if(data.best){
      best=data.best;
      diagnostic=data.diagnostic;
      if(best.coveredRatio>=request.options.targetCoverage){
        currentMode='compact';
        stopSearch();
      }else if(!request.whiteCamp && best.coveredRatio>=0.94 && best.spillSamples===0){
        stopSearch();
      }
    }
    publish();
  };
  try{
    verifier.postMessage({
      request,
      initialMode:control?.initialMode,
      resumeDecorations:control?.resumeDecorations
    });
    if(!control?.resumeDecorations?.length && currentMode==='coverage'){
      startSearchIfNeeded();
    }
  }catch(e){cancel();throw e;}
  return {
    cancel,
    stopAndApply(){if(closed||!best)return null;cancel();return best;},
    setMode(mode:PrecisionControlMode){
      if(closed)return;
      currentMode=mode;
      verifier.postMessage({control:'setMode',mode});
      if(mode==='compact'){
        stopSearch();
      }else if(!isPaused && !best){
        startSearchIfNeeded();
      }
      publish();
    },
    setCompactDropBudget(maxDropRatio:number){
      if(closed)return;
      verifier.postMessage({control:'setCompactDropBudget',maxDropRatio:Math.max(0,maxDropRatio)});
    },
    setPaused(paused:boolean){
      if(closed)return;
      isPaused=paused;
      verifier.postMessage({control:paused?'pause':'resume'});
      if(paused){
        stopSearch();
      }else if(!best && currentMode==='coverage'){
        startSearchIfNeeded();
      }
      publish();
    }
  };
}

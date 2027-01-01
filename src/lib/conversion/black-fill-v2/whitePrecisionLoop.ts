import { PRECISION_WORKER_CONFIG } from '../../../workers/precisionWorkerProtocol';
import { growThirdWave } from './thirdWave';
import { ThirdBackend } from './thirdGpu';
import { guardWhite } from './whiteGuard';
import { whiteSwapTrials } from './whiteSwap';
import { tuneWhite } from './whiteBatch';
import { royalLayout, royalScore, refineRoyal } from './royalOptimize';
import { thirdLayout, concaveLayout, gapCandidates, insertColourRepairs } from './whiteLayout';
import { planes, refineThird } from './thirdOptimize';
import { solveWhiteFill } from './whiteFill';
import { improvesWhite } from './whitePrecision';
import { createVerifier, type Checked } from './precision';
import { restoreSeedStack } from './solver';
import { isTightAngularThirdPocket } from './whiteFillGeometry';
import type { PrecisionControlState } from './precisionControl';
import type { FillRequest, Material, Pose, PrecisionStats, Shape } from './types';

type Verifier = ReturnType<typeof createVerifier>;

export interface WhiteGpuControllerHost {
  request: FillRequest;
  shape: Shape;
  pool: Material[];
  verifier: Verifier;
  control: PrecisionControlState;
  stats: PrecisionStats;
  materialCode: string;
  royalWhite: boolean;
  effectiveMinScale: number;
  maxLayerCount: number;
  maxLeakRatio: number;
  cyanLimit: number;
  hasFrontier: boolean;
  hasResume: boolean;
  getBest(): Checked | undefined;
  getCells(): Uint8Array;
  onAcceptBest(checked: Checked, accepted99: boolean): void;
  onMarkThirdRebuilt(): void;
  thirdCheckpoint(): Promise<boolean>;
  yieldAndCheckPause(): Promise<void>;
}

export class WhitePrecisionGpuController {
  readonly convex: boolean;
  readonly backend: ThirdBackend | undefined;
  readonly search: NonNullable<PrecisionStats['whiteSearch']> | undefined;
  private repairBase: Checked | undefined;
  private diagnosticVerifier: Verifier | undefined;

  constructor(private readonly host: WhiteGpuControllerHost) {
    const isWhite = !!host.request.whiteCamp;
    this.convex = isWhite && planes(host.shape).length >= 3;
    this.backend =
      isWhite &&
      host.effectiveMinScale === 0.05 &&
      host.maxLayerCount >= 32 &&
      host.verifier.grid.total > 0 &&
      host.shape.radius > 0
        ? new ThirdBackend((state) => {
            host.stats.thirdDevice = state;
            host.control.report({ stats: { ...host.stats } });
          })
        : undefined;
    this.search = this.backend
      ? (host.stats.whiteSearch = {
          route: this.convex ? 'spiral' : 'concave',
          round: 0
        } as NonNullable<PrecisionStats['whiteSearch']>)
      : undefined;
  }

  phase(state: PrecisionStats['thirdGpu']): void {
    this.host.stats.thirdGpu = state;
    this.host.control.report({ stats: { ...this.host.stats } });
  }

  private rememberRepair(checked: Checked): void {
    const r = checked.result;
    if (!this.search || r.spillSamples || r.verification?.total !== this.host.verifier.grid.total) return;
    if (
      this.repairBase &&
      r.coveredRatio - 4 * r.leakRatio <=
        this.repairBase.result.coveredRatio - 4 * this.repairBase.result.leakRatio
    ) {
      return;
    }
    this.repairBase = checked;
    this.search.repairCoverage = r.coveredRatio;
    this.search.repairLeaks = r.leakSamples;
  }

  async publishWhite(stack: Pose[], initial = false, prior?: Checked): Promise<void> {
    const { host, search } = this;
    if (
      !search ||
      host.control.modeChanged ||
      !stack.length ||
      stack.length > host.maxLayerCount ||
      stack.some((p) => p.m.part.code !== host.materialCode)
    ) {
      return;
    }
    this.phase('checking');
    const checked = initial ? await host.verifier.checkSeed(stack) : await host.verifier.check(stack, prior);
    if (host.control.modeChanged) return;
    host.stats.attempts++;
    if (typeof checked === 'string') {
      search.rejection = checked;
      if (initial) search.initialFailure = checked;
      if (checked === 'color' && host.cyanLimit && !initial && !prior) {
        search.rejection = 'cyan';
        search.cyanRejected = (search.cyanRejected ?? 0) + 1;
        this.diagnosticVerifier ??= createVerifier(
          { ...host.request, options: { ...host.request.options, concentrateCyan: false } },
          host.shape,
          128,
          host.pool,
          host.yieldAndCheckPause
        );
        const diagnostic = await this.diagnosticVerifier.check(stack);
        if (!host.control.modeChanged && typeof diagnostic !== 'string') this.rememberRepair(diagnostic);
      }
      return;
    }
    const r = checked.result;
    search.lastCoverage = r.coveredRatio;
    if (initial) search.initialCoverage = r.coveredRatio;
    if (r.spillSamples || r.leakRatio > host.maxLeakRatio || r.verification?.total !== host.verifier.grid.total) {
      search.rejection = r.spillSamples ? 'outside' : 'color';
      if (!r.spillSamples && r.leakRatio > host.maxLeakRatio) {
        search.tintRejected = (search.tintRejected ?? 0) + 1;
        if (!initial) this.rememberRepair(checked);
      }
      if (initial) search.initialFailure = search.rejection;
      return;
    }
    if (!improvesWhite(r, host.getBest()?.result, host.maxLeakRatio)) {
      search.rejection = 'noGain';
      return;
    }
    if (prior) search.exchangeGains = (search.exchangeGains ?? 0) + 1;
    search.rejection = undefined;
    host.onAcceptBest(checked, r.coveredRatio >= 0.99);
  }

  async prepareInitialSeed(): Promise<void> {
    const { host, backend, search, convex } = this;
    if (!backend || !search || host.hasResume || host.control.userMode !== 'coverage') return;
    this.phase('preparing');
    const wave =
      host.hasFrontier &&
      convex &&
      host.maxLayerCount >= 900 &&
      isTightAngularThirdPocket(host.shape, 4, host.request.options.concentrateCyan !== false);
    let found = false;
    const core = await solveWhiteFill(
      {
        ...host.request,
        mode: 'search',
        searchOffset: 0,
        searchStride: 1,
        options: {
          ...host.request.options,
          maxLayerCount: wave ? host.maxLayerCount : Math.min(host.maxLayerCount, 120),
          passes: 1,
          precisionSearch: false
        }
      },
      {
        gpuSeed: wave ? backend : undefined,
        onProgress: (p) => {
          found = !!p.best;
        },
        stop: () => host.control.modeChanged || (!wave && found)
      }
    );
    if (core?.decorations.length) {
      const seed = restoreSeedStack(core.decorations, host.pool, host.request);
      await this.publishWhite(seed, true);
      for (
        let count = Math.floor(seed.length * 0.7);
        !host.getBest() && !host.control.modeChanged && count >= 4;
        count = Math.floor(count * 0.6)
      ) {
        await this.publishWhite(seed.slice(-count));
      }
    } else {
      search.initialFailure = 'empty';
    }
    if (wave && search.initialCoverage !== undefined && search.initialCoverage < 0.7) {
      search.initialFailure = 'belowWaveThreshold';
    }
  }

  private createScorer(capacity: number) {
    const { host, backend } = this;
    if (!backend) throw Error('White GPU backend unavailable');
    return host.royalWhite
      ? royalScore(host.verifier.grid, host.pool[0], backend)
      : backend.scorer(host.verifier.grid, host.pool[0], capacity);
  }

  private refineStack(
    input: Pose[],
    count: number,
    options: {
      scorer?: ReturnType<WhitePrecisionGpuController['createScorer']>;
      preview?: (trial: Pose[]) => Promise<void>;
      repair?: boolean;
      mode?: boolean | 'balance' | 'polish' | 'step';
      thirdShift?: boolean;
    } = {}
  ): Promise<Pose[] | null> {
    const { host } = this;
    const scorer = options.scorer ?? this.createScorer(input.length);
    const mode = options.mode ?? false;
    const repair = options.repair ?? false;
    return host.royalWhite
      ? refineRoyal(
          host.shape,
          host.verifier.grid,
          host.pool[0],
          input,
          count,
          host.thirdCheckpoint,
          scorer,
          false,
          options.preview,
          repair,
          mode
        )
      : refineThird(
          host.shape,
          host.verifier.grid,
          host.pool[0],
          input,
          count,
          host.thirdCheckpoint,
          scorer,
          options.thirdShift ?? true,
          options.preview,
          repair,
          mode
        );
  }

  private async buildRebuildSource(
    attempt: number,
    wave: boolean,
    compress: boolean,
    repair: boolean,
    oversized: Pose[] | undefined,
    best: Checked | undefined,
    incumbent: Checked | undefined
  ): Promise<Pose[]> {
    const { host, backend, convex } = this;
    const turn = 2.399963 + (attempt % 37) * 0.00001 + Math.floor(attempt / 37) * 0.000001;
    const m = host.pool[0];

    let source: Pose[];
    if (compress && oversized) source = oversized;
    else if (wave && best) {
      source =
        (await growThirdWave(
          host.shape,
          host.verifier.grid,
          m,
          best.stack,
          host.effectiveMinScale,
          PRECISION_WORKER_CONFIG.thirdWaveCap,
          host.thirdCheckpoint,
          0,
          backend
        )) ?? best.stack;
    } else if (!convex) source = concaveLayout(host.shape, m, attempt);
    else if (host.royalWhite) source = royalLayout(host.shape, m, 1210, turn);
    else source = thirdLayout(host.shape, m, 1400, turn);

    if (repair && incumbent) {
      const extra = attempt % 4 === 3 ? 440 : 650;
      const mask = host.verifier.mask(incumbent);
      const base = insertColourRepairs(
        incumbent.stack,
        host.shape,
        host.verifier.grid,
        mask,
        Math.min(160, PRECISION_WORKER_CONFIG.shaderPoseCapacity - incumbent.stack.length)
      );
      source = gapCandidates(
        source,
        host.verifier.grid,
        mask,
        Math.min(
          extra + incumbent.stack.length - base.length,
          PRECISION_WORKER_CONFIG.shaderPoseCapacity - base.length
        )
      ).concat(base);
    }
    return source;
  }

  private async runLadderCut(
    initialSource: Pose[],
    budget: number,
    preview: (trial: Pose[]) => Promise<void>
  ): Promise<{ source: Pose[]; done: boolean }> {
    const { host, backend, convex } = this;
    let source = initialSource;
    const guardAt = host.royalWhite && !convex ? 999 : 600;
    const protectedCut = async (input: Pose[]) => {
      const scorer = this.createScorer(input.length);
      const guarded = await guardWhite(input, budget, scorer, host.thirdCheckpoint);
      if (!guarded || host.control.modeChanged) return;
      await preview(guarded);
      if (host.control.modeChanged || host.stats.thirdGpu === 'accepted') return;
      const polished = await this.refineStack(guarded, budget, { scorer, mode: 'polish' });
      if (polished && !host.control.modeChanged) await preview(polished);
    };

    for (const goal of [999, 800, 700, 600, 500, 400]) {
      if (goal <= budget || goal > source.length) continue;
      if (goal < source.length) {
        const next = await this.refineStack(source, goal, { mode: goal !== 999 ? 'step' : false });
        if (!next || host.control.modeChanged) break;
        source = next;
        await preview(source.slice(-budget));
      }
      if (host.control.modeChanged || host.stats.thirdGpu === 'accepted') break;
      if (goal === guardAt) await protectedCut(source);
      const nowBest = host.getBest();
      if (host.control.modeChanged || (nowBest && nowBest.result.coveredRatio >= 0.99)) break;
    }
    if (host.control.modeChanged) return { source, done: true };
    if (host.stats.thirdGpu === 'accepted') {
      host.onMarkThirdRebuilt();
      this.repairBase = undefined;
      backend?.close();
      return { source, done: true };
    }
    return { source, done: false };
  }

  async runExchangeStep(): Promise<boolean> {
    const { host, backend, search } = this;
    const best = host.getBest();
    if (
      !backend ||
      !search ||
      host.control.modeChanged ||
      !best ||
      best.stack.length > PRECISION_WORKER_CONFIG.shaderPoseCapacity ||
      best.stack.length !== host.maxLayerCount ||
      best.result.coveredRatio >= 0.99 ||
      search.exchangeRound === search.round
    ) {
      return false;
    }

    search.exchangeRound = search.round;
    this.phase('running');
    const scorer = this.createScorer(host.maxLayerCount);
    if (host.maxLayerCount === 500 && host.effectiveMinScale === 0.05) {
      const tuned = await tuneWhite(
        best.stack,
        host.shape,
        host.verifier.grid,
        backend,
        host.thirdCheckpoint,
        search.round
      );
      if (tuned && !host.control.modeChanged) await this.publishWhite(tuned);
      const cur = host.getBest()!;
      if (cur.result.coveredRatio >= 0.99) {
        host.onMarkThirdRebuilt();
        backend.close();
        return true;
      }
      if (host.control.modeChanged) return true;
      this.phase('running');
    }
    const curBeforeRefine = host.getBest()!;
    if (curBeforeRefine.result.coveredRatio >= 0.7 && search.round % 2 === 0) {
      const preview = async (trial: Pose[]) => {
        await this.publishWhite(trial);
        if (!host.control.modeChanged && host.stats.thirdGpu !== 'accepted') this.phase('running');
      };
      const trial = await this.refineStack(curBeforeRefine.stack, host.maxLayerCount, {
        scorer,
        preview,
        mode: 'balance'
      });
      if (!host.control.modeChanged && trial && host.getBest()!.result.coveredRatio < 0.99) {
        await this.publishWhite(trial);
      }
    }
    let stalls = 0;
    for (let i = 0; i < 16 && !host.control.modeChanged && host.getBest()!.result.coveredRatio < 0.99; i++) {
      const prior = host.getBest()!;
      const trials = await whiteSwapTrials(
        prior.stack,
        host.shape,
        host.verifier.grid,
        host.getCells(),
        scorer,
        search.round * 16 + i,
        host.thirdCheckpoint,
        backend
      );
      for (const trial of trials) {
        if (host.control.modeChanged) break;
        search.exchangeTrials = (search.exchangeTrials ?? 0) + 1;
        await this.publishWhite(trial, false, prior);
        if (host.getBest() !== prior) break;
      }
      stalls = host.getBest() === prior ? stalls + 1 : 0;
      if (host.getBest()!.result.coveredRatio >= 0.99 || stalls >= 2) break;
    }
    if (host.getBest()!.result.coveredRatio >= 0.99) {
      host.onMarkThirdRebuilt();
      backend.close();
    }
    return true;
  }

  async runRebuildStep(oversized: Pose[] | undefined): Promise<boolean> {
    const { host, backend, search, convex } = this;
    const best = host.getBest();
    const fitsWhiteBatch = !best || best.stack.length < PRECISION_WORKER_CONFIG.shaderPoseCapacity;
    if (
      !backend ||
      !search ||
      host.control.modeChanged ||
      !fitsWhiteBatch ||
      (best && best.result.coveredRatio >= 0.99) ||
      (host.hasResume && host.stats.attempts === 0 && !!best)
    ) {
      return false;
    }

    const budget = host.maxLayerCount;
    const attempt = search.round++;
    const wave =
      host.hasFrontier &&
      convex &&
      !attempt &&
      !!best &&
      best.result.coveredRatio >= 0.7 &&
      best.result.leakRatio <= host.maxLeakRatio &&
      budget >= 600;
    search.route = wave ? 'wave' : convex ? 'spiral' : 'concave';
    this.phase('preparing');
    const incumbent =
      this.repairBase && (!best || attempt % 2 === 1 || this.repairBase.result.coveredRatio > best.result.coveredRatio)
        ? this.repairBase
        : best;
    const compress = !!oversized && attempt % 4 === 0;
    const repair = !compress && !!incumbent && !wave && attempt % 5 !== 0 && !(oversized && attempt % 4 === 1);
    search.repairSource = compress ? 'resume' : !repair ? 'fresh' : incumbent === this.repairBase ? 'private' : 'preview';

    let source = await this.buildRebuildSource(attempt, wave, compress, repair, oversized, best, incumbent);
    if (host.control.modeChanged) return true;

    if (source.length) {
      this.phase('running');
      const preview = async (trial: Pose[]) => {
        await this.publishWhite(trial);
        if (!host.control.modeChanged && host.stats.thirdGpu !== 'accepted') this.phase('running');
      };
      const ladder = budget >= 300 && (compress || (!convex && !attempt) || attempt % 5 === 4);
      if (ladder && source.length > budget) {
        const ladderResult = await this.runLadderCut(source, budget, preview);
        source = ladderResult.source;
        if (ladderResult.done) return true;
      }

      const count = Math.min(source.length, budget);
      const staged = compress || attempt % 2 === 1;
      const candidate = ladder
        ? await this.refineStack(source, count, { mode: 'step' })
        : await this.refineStack(source, count, {
            preview,
            repair,
            mode: staged,
            thirdShift: !wave
          });
      if (host.control.modeChanged) return true;
      if (candidate) {
        await this.publishWhite(candidate);
        const curBest = host.getBest();
        if (
          (search.rejection === 'color' || search.rejection === 'cyan') &&
          (!curBest || curBest.result.coveredRatio < 0.7)
        ) {
          for (const fraction of [0.85, 0.65, 0.45]) {
            if (host.control.modeChanged) break;
            await this.publishWhite(candidate.slice(-Math.ceil(candidate.length * fraction)));
            if (!search.rejection) break;
          }
        }
      } else {
        search.rejection = 'geometry';
      }
      const afterBest = host.getBest();
      if (afterBest && afterBest.result.coveredRatio >= 0.99) {
        if (host.stats.thirdGpu !== 'accepted') this.phase('accepted');
        host.onMarkThirdRebuilt();
        this.repairBase = undefined;
        backend.close();
      }
      return true;
    }

    search.rejection = 'empty';
    this.phase('fallback');
    await host.yieldAndCheckPause();
    return false;
  }
}

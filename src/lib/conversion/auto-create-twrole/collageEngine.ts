import type { DecorationLayer } from '../../../types/role';
import {
  ALPHA_MSE_WEIGHT,
  AUTO_CREATE_EXPERIENCE_STORAGE_PREFIX,
  DEFAULT_MEMORY_NAME,
  type AutoCreateTwroleLegacyDecoEntry,
  type AutoCreateTwroleSettings,
  type AutoCreateTwroleSnapshot
} from './contracts';
import type {
  AutoCreateCanvas,
  BBox,
  Candidate,
  SourceTile,
  TargetImageData,
  TileRecord,
  TransformedImage,
  Vec3
} from './internalTypes';
import { AutoCreateDiagnosticsCollector } from './diagnostics';
import {
  BinaryMaskIndex,
  ErrorField,
  SeededRandom,
  TargetMomentIndex,
  TileSpatialIndex,
  bboxClip,
  bboxIntersects,
  pixelOffset
} from './numericCore';
import { clamp } from '../../math';
import { canvasToDataUrl, createCanvas, get2d } from './platform';
import { premultToStraightImageData } from './sourcePipeline';
import { ExperienceMemory } from './experienceMemory';
import { VariantCache } from './variantCache';
import { candidateContainmentMode, candidateFitsContainment } from './containment';
import {
  autoMaxRenderedPx,
  buildDecoDraft,
  chooseSourceIds,
  decorationFromDraft,
  proposeCandidate,
  sourceChoiceScores
} from './candidateSearch';
import {
  alphaOverFull,
  alphaOverPatch,
  copyPatchToCanvas,
  evaluateCandidateCore,
  maskedSseFull,
  maskedSsePatch,
  replacePartialSseCannotBeat
} from './collageEvaluator';
import {
  buildCollageSnapshot,
  exportCollageDecorations,
  exportCollageLegacyDeco,
  exportCollageResultTiles,
  serializeActiveSnapshotTiles,
  validateAndBuildRestoredTiles
} from './collageSnapshot';

export { replacePartialSseCannotBeat };

const EMPTY_TRANSFORMED_IMAGE: TransformedImage = {
  width: 0,
  height: 0,
  data: new Uint8ClampedArray(0),
  alphaBounds: [0, 0, 0, 0],
  alphaRowStart: new Int32Array(0),
  alphaRowEnd: new Int32Array(0),
  alphaSum: 0
};

export class ColorLearningCollage {
  private readonly canvas: Float32Array;
  private readonly errors: ErrorField;
  private readonly cache: VariantCache;
  private readonly memory: ExperienceMemory;
  private readonly maskIndex: BinaryMaskIndex;
  private readonly placementMaskIndex: BinaryMaskIndex;
  private readonly spatialIndex: TileSpatialIndex;
  private readonly tiles: TileRecord[] = [];
  private readonly globalDen: number;
  private readonly targetMoments: TargetMomentIndex;
  private readonly sourceScoreScratch: Float64Array;
  private readonly sourceIdScratch: number[] = [];
  private readonly cumulativeScoreScratch: Float64Array;
  private readonly candidateScratch: [Candidate | null, Candidate | null] = [null, null];
  private patchScratch = new Float32Array(0);
  private readonly spatialQueryScratch: number[] = [];
  private readonly activeIndicesScratch: number[] = [];
  private activeTileCount = 0;
  private previewCanvas: AutoCreateCanvas | null = null;
  private previewPixels: Uint8ClampedArray | null = null;
  private previewRevision = -1;
  private previewUrl = '';
  private canvasRevision = 0;
  private diagnosticCandidatePixels = 0;

  readonly kind = 'ts' as const;
  accepted = 0;
  rejected = 0;
  pruned = 0;
  replaced = 0;

  constructor(
    private readonly sources: SourceTile[],
    private readonly targetStraight: Uint8ClampedArray,
    private readonly targetPremult: Float32Array,
    private readonly mask: Uint8Array,
    private readonly placementMask: Uint8Array,
    private readonly width: number,
    private readonly height: number,
    private readonly rng: SeededRandom,
    private readonly settings: AutoCreateTwroleSettings,
    private readonly diagnostics: AutoCreateDiagnosticsCollector | null = null
  ) {
    this.canvas = new Float32Array(width * height * 4);
    const maskCount = Math.max(1, mask.reduce((sum, value) => sum + (value ? 1 : 0), 0));
    this.globalDen = maskCount * (3 + ALPHA_MSE_WEIGHT);
    this.targetMoments = new TargetMomentIndex(targetStraight, mask, width, height);
    this.sourceScoreScratch = new Float64Array(sources.length);
    this.cumulativeScoreScratch = new Float64Array(sources.length);
    const focusMask = new Uint8Array(mask.length);
    for (let pixel = 0; pixel < mask.length; pixel += 1) {
      focusMask[pixel] = mask[pixel] && placementMask[pixel] ? 1 : 0;
    }
    this.errors = new ErrorField(
      this.canvas,
      targetPremult,
      targetStraight,
      mask,
      width,
      height,
      settings.errorCellSize,
      focusMask
    );
    this.cache = new VariantCache(settings.variantCacheItems, diagnostics);
    this.maskIndex = new BinaryMaskIndex(mask, width, height);
    this.placementMaskIndex = new BinaryMaskIndex(placementMask, width, height);
    this.spatialIndex = new TileSpatialIndex(width, height, Math.max(16, Math.min(64, Math.round(settings.maxTileSize))));
    const experienceName = settings.experienceJson || DEFAULT_MEMORY_NAME;
    this.memory = new ExperienceMemory(`${AUTO_CREATE_EXPERIENCE_STORAGE_PREFIX}${experienceName}`, sources, settings.resetExperience);
  }

  currentMse(): number {
    return this.errors.totalSse / Math.max(1, this.globalDen);
  }

  activeCount(): number {
    return this.activeTileCount;
  }

  restoreFromSnapshot(snapshot: AutoCreateTwroleSnapshot): boolean {
    const restoredExperience = this.memory.prepareSnapshotState(snapshot.experienceState);
    if (!restoredExperience) return false;
    const restored = validateAndBuildRestoredTiles(
      snapshot,
      this.sources,
      this.width,
      this.height,
      { cache: this.cache, placementMask: this.placementMask }
    );
    if (!restored) return false;

    this.tiles.splice(0, this.tiles.length, ...restored);
    this.activeTileCount = restored.length;
    this.spatialIndex.clear();
    for (let index = 0; index < restored.length; index += 1) {
      this.spatialIndex.update(index, restored[index].bbox);
    }
    this.accepted = snapshot.accepted;
    this.rejected = snapshot.rejected;
    this.pruned = snapshot.pruned;
    this.replaced = snapshot.replaced;

    this.canvas.fill(0);
    for (const tile of this.tiles) {
      alphaOverFull(this.canvas, this.width, tile.bbox, this.tileRgba(tile));
    }
    this.errors.recomputeAll();
    this.memory.commitSnapshotState(restoredExperience);
    this.markCanvasChanged();
    return true;
  }

  createSnapshot(
    step: number,
    totalSteps: number,
    finalPruneStep: number,
    seed: number,
    target: Pick<TargetImageData, 'width' | 'height' | 'sourceWidth' | 'sourceHeight'>,
    targetSignature: string,
    warnings: string[],
    signatures?: Pick<AutoCreateTwroleSnapshot, 'sourceSignature' | 'settingsSignature'>,
    precomputedTiles?: AutoCreateTwroleSnapshot['tiles']
  ): AutoCreateTwroleSnapshot {
    const rngSnap = this.rng.snapshot();
    return buildCollageSnapshot({
      tiles: precomputedTiles ?? serializeActiveSnapshotTiles(this.tiles),
      sources: this.sources,
      settings: this.settings,
      rngState: rngSnap.state,
      rngSpareNormal: rngSnap.spareNormal,
      experienceState: this.memory.snapshotState(),
      step,
      totalSteps,
      finalPruneStep,
      seed,
      target,
      targetSignature,
      warnings,
      accepted: this.accepted,
      rejected: this.rejected,
      pruned: this.pruned,
      replaced: this.replaced,
      mse: this.currentMse(),
      signatures
    });
  }

  exportDecorations(): DecorationLayer[] {
    return exportCollageDecorations(this.tiles);
  }

  exportLegacyDeco(): AutoCreateTwroleLegacyDecoEntry[] {
    return exportCollageLegacyDeco(this.tiles);
  }

  exportResultTiles(): { decorations: DecorationLayer[]; legacy: AutoCreateTwroleLegacyDecoEntry[] } {
    return exportCollageResultTiles(this.tiles);
  }

  exportCheckpointTiles(): {
    decorations: DecorationLayer[];
    legacy: AutoCreateTwroleLegacyDecoEntry[];
    snapshotTiles: AutoCreateTwroleSnapshot['tiles'];
  } {
    const { decorations, legacy } = exportCollageResultTiles(this.tiles);
    return {
      decorations,
      legacy,
      snapshotTiles: serializeActiveSnapshotTiles(this.tiles)
    };
  }

  runStep(step: number, totalSteps: number): boolean {
    let didWork = false;
    const active = this.activeCount();
    if (this.settings.tileBudget > 0 && active >= this.settings.tileBudget) {
      if (step % 2 === 0) didWork = this.tryReplaceOnce(step, totalSteps);
      if (!didWork) didWork = this.tryPruneOnce();
    } else {
      didWork = this.tryAdd(step, totalSteps);
      if (step % Math.max(1, Math.round(this.settings.removeEvery)) === 0 && this.activeCount() > 0) {
        this.tryPrune(this.settings.pruneRounds);
      }
      if (step % Math.max(1, Math.round(this.settings.replaceEvery)) === 0 && this.activeCount() > 0) {
        this.tryReplaceOnce(step, totalSteps);
      }
    }
    if (step % Math.max(250, Math.round(this.settings.fullErrorRecomputeEvery)) === 0) {
      this.recomputeErrors();
    }
    return didWork;
  }

  saveMemory(): void {
    this.memory.save();
  }

  async previewDataUrl(): Promise<string> {
    if (this.previewRevision === this.canvasRevision && this.previewUrl) return this.previewUrl;
    this.previewPixels ??= new Uint8ClampedArray(this.canvas.length);
    this.previewCanvas ??= createCanvas(this.width, this.height);
    const imageData = premultToStraightImageData(this.canvas, this.width, this.height, this.previewPixels);
    get2d(this.previewCanvas, false).putImageData(imageData, 0, 0);
    this.previewUrl = await canvasToDataUrl(this.previewCanvas);
    this.previewRevision = this.canvasRevision;
    return this.previewUrl;
  }

  private markCanvasChanged(): void {
    this.canvasRevision += 1;
  }

  private evaluateCandidateCore(candidate: Candidate, incumbentScore: number): Candidate | null {
    return evaluateCandidateCore(
      {
        canvas: this.canvas,
        targetPremult: this.targetPremult,
        mask: this.mask,
        placementMask: this.placementMask,
        maskIndex: this.maskIndex,
        placementMaskIndex: this.placementMaskIndex,
        width: this.width,
        height: this.height,
        globalDen: this.globalDen,
        tilePenaltyMse: this.settings.tilePenaltyMse,
        diagnostics: this.diagnostics,
        onPixelEvaluated: this.diagnostics ? () => { this.diagnosticCandidatePixels += 1; } : undefined
      },
      candidate,
      incumbentScore
    );
  }

  private evaluateCandidate(candidate: Candidate, incumbentScore = Number.NEGATIVE_INFINITY): Candidate | null {
    if (!this.diagnostics) return this.evaluateCandidateCore(candidate, incumbentScore);
    this.diagnostics.add('candidatesEvaluated');
    this.diagnosticCandidatePixels = 0;
    try {
      return this.diagnostics.measure('candidateEvaluation', () => this.evaluateCandidateCore(candidate, incumbentScore));
    } finally {
      this.diagnostics.add('candidatePixelsEvaluated', this.diagnosticCandidatePixels);
    }
  }

  private localTargetStats(x: number, y: number, radius: number): { mean: Vec3; std: Vec3; complexity: number } {
    const indexed = this.targetMoments.stats(x, y, radius);
    if (indexed) return indexed;

    const offset = pixelOffset(this.width, clamp(x, 0, this.width - 1), clamp(y, 0, this.height - 1));
    return {
      mean: [this.targetStraight[offset], this.targetStraight[offset + 1], this.targetStraight[offset + 2]],
      std: [0, 0, 0],
      complexity: 0
    };
  }

  private focusGradientColor(focusX: number, focusY: number): { color: Vec3; std: Vec3; complexity: number } {
    const stats = this.localTargetStats(focusX, focusY, this.settings.gradientLocalRadius);
    const offset = pixelOffset(this.width, clamp(focusX, 0, this.width - 1), clamp(focusY, 0, this.height - 1));
    const mix = clamp(this.settings.gradientPixelMix, 0, 1);
    return {
      color: [
        this.targetStraight[offset] * mix + stats.mean[0] * (1 - mix),
        this.targetStraight[offset + 1] * mix + stats.mean[1] * (1 - mix),
        this.targetStraight[offset + 2] * mix + stats.mean[2] * (1 - mix)
      ],
      std: stats.std,
      complexity: stats.complexity
    };
  }

  private generateBestAddCandidate(progress: number): Candidate | null {
    const focus = this.errors.chooseFocus(this.rng);
    const target = this.focusGradientColor(focus.x, focus.y);
    const allScores = sourceChoiceScores(this.sources, target.color, this.memory, this.settings, target.std, this.sourceScoreScratch);
    const sourceIds = chooseSourceIds(this.sources, target.color, this.memory, this.rng, this.settings, target.std, undefined, undefined, allScores, this.sourceIdScratch);
    if (!sourceIds.length) return null;

    this.fillCumulativeScores(sourceIds, allScores);
    let bestSlot = -1;
    let proposalSlot = 0;
    const batch = Math.max(1, Math.round(this.settings.candidateBatch));
    const jitter = Math.max(1, this.settings.errorCellSize * 0.35);
    const isGradient = target.complexity >= this.settings.gradientComplexityThreshold;
    let desiredPx: number | undefined;
    let maxRenderedPx = this.settings.maxRenderedPx;
    if (isGradient) {
      desiredPx = Math.max(this.settings.minRenderedPx, this.settings.gradientOriginalMaxPx);
      const autoMax = maxRenderedPx > 0 ? maxRenderedPx : autoMaxRenderedPx(this.width, this.height);
      maxRenderedPx = Math.min(autoMax, this.settings.gradientOriginalMaxPx);
    }
    const proposalOptions = {
      desiredPx,
      maxRenderedPx,
      centerJitterPx: jitter,
      acceptGeometry: (bbox: BBox) => {
        const best = bestSlot >= 0 ? this.candidateScratch[bestSlot] : null;
        if (!best) return true;
        const upperScore = this.errors.focusSseUpperBound(bbox) / Math.max(1, this.globalDen)
          - this.settings.tilePenaltyMse;
        return upperScore > best.score;
      }
    };

    for (let i = 0; i < batch; i += 1) {
      const sourceId = sourceIds[this.rng.weightedIndexFromCumulative(this.cumulativeScoreScratch, sourceIds.length)];
      const candidate = proposeCandidate(
        this.sources,
        sourceId,
        focus.x,
        focus.y,
        this.width,
        this.height,
        progress,
        this.rng,
        this.cache,
        this.settings,
        proposalOptions,
        this.diagnostics,
        this.candidateScratch[proposalSlot]
      );
      if (!candidate) continue;
      this.candidateScratch[proposalSlot] = candidate;
      const best = bestSlot >= 0 ? this.candidateScratch[bestSlot] : null;
      const evaluated = this.evaluateCandidate(candidate, best?.score ?? Number.NEGATIVE_INFINITY);
      if (evaluated && (!best || evaluated.score > best.score)) {
        bestSlot = proposalSlot;
        proposalSlot = 1 - bestSlot;
      }
    }
    return bestSlot >= 0 ? this.candidateScratch[bestSlot] : null;
  }

  private fillCumulativeScores(sourceIds: readonly number[], scores: ArrayLike<number>): void {
    let total = 0;
    for (let index = 0; index < sourceIds.length; index += 1) {
      total += Math.max(1.0e-12, scores[sourceIds[index]]);
      this.cumulativeScoreScratch[index] = total;
    }
  }

  private recordFromCandidate(candidate: Candidate): TileRecord {
    const source = this.sources[candidate.sourceId];
    this.cache.remember(source, candidate.sxInternal, candidate.syInternal, candidate.rDeg, candidate.rgba);
    this.diagnostics?.add('decoDraftsAllocated');
    const draft = buildDecoDraft(
      source,
      candidate.centerX,
      candidate.centerY,
      candidate.sxInternal,
      candidate.syInternal,
      candidate.rDeg,
      this.width,
      this.height
    );
    return {
      active: true,
      sourceId: candidate.sourceId,
      sxInternal: candidate.sxInternal,
      syInternal: candidate.syInternal,
      rDeg: candidate.rDeg,
      bbox: [...candidate.bbox] as BBox,
      centerX: candidate.centerX,
      centerY: candidate.centerY,
      decoration: decorationFromDraft(draft),
      legacy: draft.legacy,
      gainMse: candidate.globalGainMse
    };
  }

  private acceptCandidate(candidate: Candidate, memoryColor?: Vec3): void {
    this.assertCandidateContained(candidate);
    const apply = () => {
      alphaOverFull(this.canvas, this.width, candidate.bbox, candidate.rgba);
      this.errors.updateBBox(candidate.bbox);
    };
    if (this.diagnostics) {
      this.diagnostics.measure('candidateApply', apply);
    } else {
      apply();
    }
    const tileIndex = this.tiles.length;
    this.tiles.push(this.recordFromCandidate(candidate));
    this.spatialIndex.update(tileIndex, candidate.bbox);
    this.activeTileCount += 1;
    this.markCanvasChanged();
    this.accepted += 1;
    this.diagnostics?.add('tilesAccepted');
    const source = this.sources[candidate.sourceId];
    const color = memoryColor ?? this.focusGradientColor(candidate.centerX, candidate.centerY).color;
    this.memory.noteTrial(source.code, color, true, candidate.globalGainMse);
  }

  private assertCandidateContained(candidate: Candidate): void {
    if (!candidateFitsContainment(candidate.rgba, candidate.bbox, this.placementMask, this.width, this.height)) {
      throw new Error('AutoCreate invariant failed: candidate escaped the target alpha containment mask.');
    }
  }

  private candidateFitsPlacementFast(candidate: Candidate): boolean {
    const mode = candidateContainmentMode(
      candidate.rgba,
      candidate.bbox,
      this.placementMask,
      this.width,
      this.height,
      this.placementMaskIndex
    );
    if (mode === 'invalid') {
      this.diagnostics?.add('containmentRejected');
      return false;
    }
    if (mode === 'fast') {
      this.diagnostics?.add('containmentFastAccepted');
      return true;
    }
    this.diagnostics?.add('containmentFallbacks');
    const fits = candidateFitsContainment(
      candidate.rgba,
      candidate.bbox,
      this.placementMask,
      this.width,
      this.height
    );
    if (!fits) this.diagnostics?.add('containmentRejected');
    return fits;
  }

  tryAdd(step: number, totalSteps: number): boolean {
    try {
      if (this.settings.tileBudget > 0 && this.activeCount() >= this.settings.tileBudget) return false;
      const progress = step / Math.max(1, totalSteps);
      const best = this.generateBestAddCandidate(progress);
      if (!best) {
        this.rejected += 1;
        return false;
      }
      const targetColor = this.focusGradientColor(best.centerX, best.centerY).color;
      const source = this.sources[best.sourceId];
      if (best.score > 0) {
        this.acceptCandidate(best, targetColor);
        return true;
      }
      this.memory.noteTrial(source.code, targetColor, false, best.globalGainMse);
      this.rejected += 1;
      return false;
    } finally {
      this.releaseCandidateScratchImages();
    }
  }

  private releaseCandidateScratchImages(): void {
    for (const candidate of this.candidateScratch) {
      if (candidate) candidate.rgba = EMPTY_TRANSFORMED_IMAGE;
    }
  }

  private activeIndices(): number[] {
    const active = this.activeIndicesScratch;
    active.length = 0;
    for (let index = 0; index < this.tiles.length; index += 1) {
      if (this.tiles[index].active) active.push(index);
    }
    return active;
  }

  private tileRgba(tile: TileRecord): TransformedImage {
    return this.cache.get(this.sources[tile.sourceId], tile.sxInternal, tile.syInternal, tile.rDeg);
  }

  private acquirePatchBuffer(length: number): Float32Array {
    if (this.patchScratch.length < length) {
      let capacity = Math.max(16, this.patchScratch.length || 16);
      while (capacity < length) capacity *= 2;
      this.patchScratch = new Float32Array(capacity);
      this.diagnostics?.add('scratchBuffersAllocated');
    }
    const patch = this.patchScratch.length === length ? this.patchScratch : this.patchScratch.subarray(0, length);
    patch.fill(0);
    return patch;
  }

  private renderPatchFromTiles(bbox: BBox, excludeIndex?: number, replaceIndex?: number, replacement?: Candidate): Float32Array {
    const [left, top, right, bottom] = bbox;
    const patchWidth = right - left;
    const out = this.acquirePatchBuffer(patchWidth * (bottom - top) * 4);
    const tileIndices = this.spatialIndex.query(bbox, this.spatialQueryScratch);
    if (
      replaceIndex != null &&
      replacement &&
      bboxIntersects(replacement.bbox, bbox) &&
      !tileIndices.includes(replaceIndex)
    ) {
      tileIndices.push(replaceIndex);
      tileIndices.sort((a, b) => a - b);
    }

    for (const index of tileIndices) {
      const tile = this.tiles[index];
      if (!tile?.active) continue;
      if (excludeIndex != null && index === excludeIndex) continue;

      const useReplacement = replaceIndex != null && index === replaceIndex && replacement != null;
      const tileBox = useReplacement ? replacement.bbox : tile.bbox;
      if (!bboxIntersects(tileBox, bbox)) continue;
      const rgba = useReplacement ? replacement.rgba : this.tileRgba(tile);

      const il = Math.max(left, tileBox[0]);
      const it = Math.max(top, tileBox[1]);
      const ir = Math.min(right, tileBox[2]);
      const ib = Math.min(bottom, tileBox[3]);
      if (ir <= il || ib <= it) continue;

      alphaOverPatch(
        out,
        patchWidth,
        rgba,
        il - tileBox[0],
        it - tileBox[1],
        il - left,
        it - top,
        ir - il,
        ib - it
      );
    }
    return out;
  }

  tryPruneOnce(): boolean {
    return this.diagnostics
      ? this.diagnostics.measure('pruneReplace', () => this.tryPruneOnceCore())
      : this.tryPruneOnceCore();
  }

  private tryPruneOnceCore(): boolean {
    const active = this.activeIndices();
    if (!active.length) return false;
    const sampleSize = Math.max(1, Math.round(this.settings.pruneSampleSize));
    if (active.length > sampleSize) {
      this.rng.shuffle(active);
      active.length = sampleSize;
    }
    active.sort((a, b) => this.tiles[a].gainMse - this.tiles[b].gainMse);

    for (const index of active) {
      const tile = this.tiles[index];
      const clipped = bboxClip(tile.bbox, this.width, this.height);
      if (!clipped) {
        tile.active = false;
        this.spatialIndex.remove(index);
        this.activeTileCount = Math.max(0, this.activeTileCount - 1);
        this.pruned += 1;
        this.diagnostics?.add('tilesPruned');
        return true;
      }
      const before = maskedSseFull(this.canvas, this.targetPremult, this.maskIndex, this.width, clipped);
      const afterPatch = this.renderPatchFromTiles(clipped, index);
      const after = maskedSsePatch(afterPatch, this.targetPremult, this.maskIndex, this.width, clipped, this.diagnostics);
      const deltaGlobal = (after - before) / Math.max(1, this.globalDen);
      if (deltaGlobal <= this.settings.tilePenaltyMse * this.settings.prunePenaltyFactor) {
        copyPatchToCanvas(this.canvas, this.width, afterPatch, clipped);
        tile.active = false;
        this.spatialIndex.remove(index);
        this.activeTileCount = Math.max(0, this.activeTileCount - 1);
        this.errors.updateBBox(clipped);
        this.markCanvasChanged();
        this.pruned += 1;
        this.diagnostics?.add('tilesPruned');
        return true;
      }
    }
    return false;
  }

  tryPrune(roundsCount: number): number {
    let count = 0;
    for (let i = 0; i < Math.max(1, Math.round(roundsCount)); i += 1) {
      if (!this.tryPruneOnce()) break;
      count += 1;
    }
    return count;
  }

  tryReplaceOnce(step: number, totalSteps: number): boolean {
    try {
      return this.diagnostics
        ? this.diagnostics.measure('pruneReplace', () => this.tryReplaceOnceCore(step, totalSteps))
        : this.tryReplaceOnceCore(step, totalSteps);
    } finally {
      this.releaseCandidateScratchImages();
    }
  }

  private tryReplaceOnceCore(step: number, totalSteps: number): boolean {
    const active = this.activeIndices();
    if (!active.length) return false;
    const tileIndex = active[this.rng.integer(0, active.length)];
    const old = this.tiles[tileIndex];
    const clipped = bboxClip(old.bbox, this.width, this.height);
    if (!clipped) return false;

    const target = this.focusGradientColor(old.centerX, old.centerY);
    const allScores = sourceChoiceScores(this.sources, target.color, this.memory, this.settings, target.std, this.sourceScoreScratch);
    const sourceIds = chooseSourceIds(
      this.sources,
      target.color,
      this.memory,
      this.rng,
      this.settings,
      target.std,
      Math.max(4, Math.floor(this.settings.colorTopk / 2)),
      Math.max(this.settings.exploration, 0.1),
      allScores,
      this.sourceIdScratch
    );
    if (!sourceIds.length) return false;

    this.fillCumulativeScores(sourceIds, allScores);
    const desiredPx = Math.max(4, old.bbox[2] - old.bbox[0], old.bbox[3] - old.bbox[1]);
    const progress = step / Math.max(1, totalSteps);
    const proposalOptions = {
      desiredPx,
      maxRenderedPx: this.settings.maxRenderedPx,
      rotationProb: Math.min(0.5, this.settings.rotationProb + 0.1),
      flipProb: this.settings.flipProb,
      centerJitterPx: Math.max(1, this.settings.errorCellSize * 0.1)
    };
    let bestSlot = -1;
    let proposalSlot = 0;
    let bestGainMse = this.settings.replaceMinGainMse;
    const globalDen = Math.max(1, this.globalDen);

    for (let i = 0; i < Math.max(1, Math.round(this.settings.replaceCandidateBatch)); i += 1) {
      const sourceId = sourceIds[this.rng.weightedIndexFromCumulative(this.cumulativeScoreScratch, sourceIds.length)];
      const candidate = proposeCandidate(
        this.sources,
        sourceId,
        old.centerX,
        old.centerY,
        this.width,
        this.height,
        progress,
        this.rng,
        this.cache,
        this.settings,
        proposalOptions,
        this.diagnostics,
        this.candidateScratch[proposalSlot]
      );
      if (!candidate) continue;
      this.candidateScratch[proposalSlot] = candidate;
      if (!this.candidateFitsPlacementFast(candidate)) continue;
      const union = bboxClip([
        Math.min(old.bbox[0], candidate.bbox[0]),
        Math.min(old.bbox[1], candidate.bbox[1]),
        Math.max(old.bbox[2], candidate.bbox[2]),
        Math.max(old.bbox[3], candidate.bbox[3])
      ], this.width, this.height);
      if (!union) continue;
      const beforeUnion = maskedSseFull(this.canvas, this.targetPremult, this.maskIndex, this.width, union);
      const stopAt = beforeUnion - bestGainMse * globalDen;
      const afterPatch = this.renderPatchFromTiles(union, undefined, tileIndex, candidate);
      const afterUnion = maskedSsePatch(
        afterPatch,
        this.targetPremult,
        this.maskIndex,
        this.width,
        union,
        this.diagnostics,
        stopAt,
        beforeUnion,
        bestGainMse,
        globalDen
      );
      const gainMse = (beforeUnion - afterUnion) / globalDen;
      if (gainMse > bestGainMse) {
        candidate.sseBefore = beforeUnion;
        candidate.sseAfter = afterUnion;
        candidate.globalGainMse = gainMse;
        candidate.score = gainMse;
        bestSlot = proposalSlot;
        proposalSlot = 1 - bestSlot;
        bestGainMse = gainMse;
      }
    }

    const best = bestSlot >= 0 ? this.candidateScratch[bestSlot] : null;
    if (!best) return false;
    this.assertCandidateContained(best);

    const union = bboxClip([
      Math.min(old.bbox[0], best.bbox[0]),
      Math.min(old.bbox[1], best.bbox[1]),
      Math.max(old.bbox[2], best.bbox[2]),
      Math.max(old.bbox[3], best.bbox[3])
    ], this.width, this.height);
    if (!union) return false;
    const afterPatch = this.renderPatchFromTiles(union, undefined, tileIndex, best);
    copyPatchToCanvas(this.canvas, this.width, afterPatch, union);
    this.tiles[tileIndex] = this.recordFromCandidate(best);
    this.tiles[tileIndex].gainMse = best.globalGainMse;
    this.spatialIndex.update(tileIndex, best.bbox);
    this.errors.updateBBox(union);
    this.markCanvasChanged();
    this.replaced += 1;
    this.diagnostics?.add('tilesReplaced');
    this.memory.noteTrial(this.sources[best.sourceId].code, target.color, true, best.globalGainMse);
    return true;
  }

  recomputeErrors(): void {
    this.errors.recomputeAll();
  }
}

import type { TransformValues } from '../../types/role';
import type { ReferenceImageLayer } from '../../types/referenceImage';

export interface EditPlaybackControlsConfig {
  bodyAnimationLabel: string;
  bodyAnimationPlaying: boolean;
  playbackToolVisible: boolean;
  onOpenWeaponAnimation(): void;
  onStartWeaponAnimation(): void;
  onStopWeaponAnimation(): void;
  onRestartWeaponAnimation(): void;
  onTogglePlaybackTool(): void;
}

export interface EditStageOptionsConfig {
  headGlowAlwaysOn: boolean;
  stageDecoClickSelect: boolean;
  facingQuarterTurns: number;
  stageScale: number;
  stageMinScale: number;
  stageMaxScale: number;
  onFaceRotate(): void;
  onToggleHeadGlowAlwaysOn(): void;
  onToggleStageDecoClickSelect(): void;
  onStageScaleChange(scale: number): void;
}

export interface EditTransformLimits {
  positionRange: number;
  /** Deco scale slider range (head deco uses 1..2 in the original). */
  selectionScaleMin: number;
  selectionScaleMax: number;
  /** Deco ratio slider range (head deco uses 1..2 in the original). */
  selectionRatioMin: number;
  selectionRatioMax: number;
}

export interface EditTransformHandlers {
  onBeginTransient(preview?: boolean): void;
  onCommitTransient(): void;
  onCancelTransient?(): void;
  onCancelSelection(): void;
  onTransformChange(patch: Partial<TransformValues>, commit?: boolean): void;
}

export interface EditMirrorActions {
  onFlip(): void;
  onMirrorCopyHorizontal(): void;
  onMirrorCopyVertical(): void;
  onCenterMirrorCopyHorizontal(): void;
  onCenterMirrorCopyVertical(): void;
}

export interface EditReferenceImageHandlers {
  onBeginTransform?(): void;
  onCommitTransform?(): void;
  onCancelTransform?(): void;
  onTransformChange?(patch: { x?: number; y?: number; scale?: number; opacity?: number }, commit?: boolean): void;
}

export interface EditControlsProps {
  disabled: boolean;
  transformDisabled?: boolean;
  selectionLocked?: boolean;
  referenceImageLocked?: boolean;
  faceAlwaysEnabled?: boolean;
  editValues: TransformValues;
  referenceImage?: ReferenceImageLayer | null;
  playback: EditPlaybackControlsConfig;
  stageOptions: EditStageOptionsConfig;
  limits: EditTransformLimits;
  transformHandlers: EditTransformHandlers;
  mirrorActions: EditMirrorActions;
  referenceImageHandlers?: EditReferenceImageHandlers;
}

export interface RangeControlProps {
  label: string;
  testId?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  hint?: string;
  numberMin?: number | null;
  numberMax?: number | null;
  onBegin(): void;
  onCommit(): void;
  onCancel?(): void;
  onChange(value: number, commit?: boolean): void;
}

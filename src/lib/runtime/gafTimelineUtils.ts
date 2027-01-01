import type {
  GafElementSerialized,
  GafFrameInstanceSerialized,
  GafMatrixSerialized,
  GafRuntimeManifest,
  GafTimeline
} from '../../types/gafRuntime';

export function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export function resolveGafTimelineId(manifest: GafRuntimeManifest, linkageOrId: string): string | null {
  const fromLinkage = manifest.timelinesByLinkage[linkageOrId];
  if (fromLinkage != null && fromLinkage !== '') return fromLinkage;
  if (manifest.timelinesById[linkageOrId]) return linkageOrId;
  return null;
}

export function resolveGafTimeline(manifest: GafRuntimeManifest, linkageOrId: string): GafTimeline | null {
  const id = resolveGafTimelineId(manifest, linkageOrId);
  return id ? manifest.timelinesById[id] ?? null : null;
}

export function elementPivotMatrix(element: GafElementSerialized): GafMatrixSerialized {
  const scaleX = Number.isFinite(element.scaleX) && Math.abs(element.scaleX) > 1e-8 ? element.scaleX : 1;
  const scaleY = Number.isFinite(element.scaleY) && Math.abs(element.scaleY) > 1e-8 ? element.scaleY : 1;
  return {
    a: 1 / scaleX,
    b: 0,
    c: 0,
    d: 1 / scaleY,
    tx: -finiteOr(element.pivotX, 0) / scaleX,
    ty: -finiteOr(element.pivotY, 0) / scaleY
  };
}

// The generated manifest and its decoded frames are immutable for their
// lifetime. Cache ordering by frame identity, not by a clip or frame number,
// so multiple instances (and animation loops) share it without mixing manifests.
const sortedTimelineFrames = new WeakMap<
  readonly GafFrameInstanceSerialized[],
  readonly GafFrameInstanceSerialized[]
>();

export function timelineRenderOrder(
  frame: readonly GafFrameInstanceSerialized[]
): readonly GafFrameInstanceSerialized[] {
  if (frame.length < 2) return frame;
  const cached = sortedTimelineFrames.get(frame);
  if (cached) return cached;
  let ordered = frame;
  for (let index = 1; index < frame.length; index++) {
    if (!(frame[index - 1].zIndex <= frame[index].zIndex)) {
      ordered = frame.toSorted((a, b) => a.zIndex - b.zIndex);
      break;
    }
  }
  sortedTimelineFrames.set(frame, ordered);
  return ordered;
}

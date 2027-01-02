import type { DragPreview } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { editDecorations } from './decorationEdits';
import type { DecorationTransformTarget } from './editorHistoryTypes';

const fields = ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const;

export type TransformDraft = ReadonlyMap<string, Partial<Omit<DecorationTransformTarget, 'id'>>>;

export function createTransformDraft(before: DecorationTransformTarget[], after: DecorationTransformTarget[]): TransformDraft {
  const originals = new Map(before.map(item => [item.id, item]));
  const draft = new Map<string, Partial<DecorationTransformTarget>>();
  for (const item of after) {
    const original = originals.get(item.id);
    if (!original) continue;
    const patch: Partial<DecorationTransformTarget> = {};
    for (const field of fields) if (item[field] !== original[field]) patch[field] = item[field];
    if (Object.keys(patch).length) draft.set(item.id, patch);
  }
  return draft;
}

export function applyTransformDraft(role: RoleDocument, draft: TransformDraft): RoleDocument {
  return editDecorations(role, draft.keys(), item => {
    const patch = draft.get(item.id);
    if (!patch) return item;
    return fields.some(key => patch[key] !== undefined && patch[key] !== item[key]) ? { ...item, ...patch } : item;
  });
}

function commonOffset(origins: DragPreview['items'], items: readonly DecorationTransformTarget[], axis: 'x' | 'y'): number {
  let nearest = 0;
  for (let i = 1; i < origins.length; i++) {
    if (Math.abs(origins[i][axis]) < Math.abs(origins[nearest][axis])) nearest = i;
  }
  return items[nearest][axis] - origins[nearest][axis];
}

function sharedTranslation(origins: DragPreview['items'], items: readonly DecorationTransformTarget[]) {
  const dx = commonOffset(origins, items, 'x');
  const dy = commonOffset(origins, items, 'y');
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  return items.every((item, i) => origins[i].x + dx === item.x && origins[i].y + dy === item.y) ? { dx, dy } : null;
}

export function nextTransformPreview(
  previous: DragPreview | null,
  items: readonly DecorationTransformTarget[],
  baseline: readonly DecorationTransformTarget[],
  nextId: () => string
): DragPreview | null {
  if (!items.length) return null;
  const sameSelection = previous?.items.length === items.length && items.every((item, i) => previous.items[i].id === item.id);
  const originals = new Map(baseline.map(item => [item.id, item]));
  const origins = items.map(item => originals.get(item.id));
  const positionsOnly =
    origins.every((item): item is DecorationTransformTarget => item !== undefined) &&
    items.every((item, i) => {
      const original = origins[i];
      return original.rotation === item.rotation && original.scaleX === item.scaleX && original.scaleY === item.scaleY;
    });
  if (positionsOnly) {
    if (sameSelection && previous && !previous.transform) {
      const offset = sharedTranslation(previous.items, items);
      if (offset) return { ...previous, ...offset };
    } else {
      const offset = sharedTranslation(origins, items);
      if (offset) {
        return { dragId: nextId(), items: origins.map(({ id, x, y }) => ({ id, x, y })), ...offset };
      }
    }
  }
  return {
    dragId: sameSelection && previous?.transform ? previous.dragId : nextId(),
    transform: true,
    items,
    dx: 0,
    dy: 0
  };
}

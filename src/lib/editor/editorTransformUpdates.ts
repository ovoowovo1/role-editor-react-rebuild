import type { DecorationLayer, RoleDocument } from '../../types/role';
import { touch } from './editorRoleUtils';
import { editDecorationArray, layerIndex, rememberDecorationTransforms } from './decorationEdits';
import { PERSISTENT_VECTOR_THRESHOLD } from './persistentDecorationArray';

/** Only for pure transform commands; structural/mutating commands use updateRole. */
export function applyTransformUpdate(
  current: RoleDocument,
  updater: (role: RoleDocument) => RoleDocument
): RoleDocument {
  const next = updater(current);
  return next === current ? current : touch(next);
}

/** Map x/y/scaleX/scaleY/rotation only; other layer fields must not be edited here.
 * Retain unchanged values, including when clamping turns an edit into a no-op.
 */
export function mapSelectedDecorationTransforms(
  role: RoleDocument,
  selectedIds: readonly string[],
  transform: (layer: DecorationLayer) => DecorationLayer
): RoleDocument {
  const selected = new Set(selectedIds);
  if (!selected.size) return role;
  const keepUnchanged = (before: DecorationLayer) => {
    const after = transform(before);
    return before === after || (
      before.x === after.x && before.y === after.y &&
      before.scaleX === after.scaleX && before.scaleY === after.scaleY &&
      before.rotation === after.rotation
    ) ? before : after;
  };

  const items = role.decorations;
  // A sparse transform can reuse the ID index and persistent array. Fall
  // back to the full scan for dense selection or duplicate legacy IDs.
  if (items.length > PERSISTENT_VECTOR_THRESHOLD && selected.size < items.length / 4 &&
    layerIndex(items).size === items.length) {
    const decorations = editDecorationArray(items, selected, keepUnchanged);
    return decorations === items ? role : { ...role, decorations };
  }

  let decorations: DecorationLayer[] | undefined;
  const changedIndices: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const before = items[index];
    if (!selected.has(before.id)) continue;
    const after = keepUnchanged(before);
    if (before === after) continue;
    decorations ??= items.slice();
    decorations[index] = after;
    changedIndices.push(index);
  }
  if (!decorations) return role;
  rememberDecorationTransforms(items, decorations, changedIndices);
  return { ...role, decorations };
}

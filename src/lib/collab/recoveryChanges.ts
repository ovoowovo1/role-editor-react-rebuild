import type { RoleDocument } from '../../types/role';
import { editDecorationArray, layerIndex } from '../editor/decorationEdits';
import type { RoleHistoryPatch } from '../editor/editorHistoryTypes';

type Target = 'layer' | 'head' | 'group' | 'role' | 'parts' | 'partFrames' | 'partScales';

export interface RecoveryChange {
  target: Target;
  id: string;
  field: string;
  before: unknown;
  after: unknown;
}

// Keep only the IDs touched by this command. The editor's ID pool spans the entire session.
export function recoveryChanges(patch: RoleHistoryPatch): RecoveryChange[] {
  const result: RecoveryChange[] = [];
  const ids = patch.idPool.ids;
  const add = (target: Target, id: string, field: string, before: unknown, after: unknown) => {
    if (before !== after) result.push({ target, id, field, before, after });
  };
  const fields = (target: Target, id: string, before: object, after: object) => {
    for (const key of Object.keys(after)) add(target, id, key, Reflect.get(before, key), Reflect.get(after, key));
  };
  for (const [key, change] of Object.entries(patch.headLayer)) {
    add('head', '', key, change.before, change.after);
  }
  for (const key of ['name', 'camp', 'gender', 'positionRange'] as const) {
    const change = patch[key];
    if (change) add('role', '', key, change.before, change.after);
  }
  for (const key of ['parts', 'partFrames', 'partScales'] as const) {
    const change = patch[key];
    if (change) fields(key, '', change.before, change.after);
  }
  for (const target of ['layer', 'group'] as const) {
    const batch = target === 'layer' ? patch.decorations : patch.groups;
    for (const item of batch.fields) fields(target, ids[item.index], item.before, item.after);
    for (const item of batch.presence) add(target, ids[item.index], 'presence', item.before, item.after);
  }
  const visibility = patch.decorations.visibility;
  visibility?.indices.forEach((index, i) => {
    add('layer', ids[index], 'visible', Boolean(visibility.before[i]), Boolean(visibility.after[i]));
  });
  if (patch.layerOrder) {
    const resolve = (index: number) => ids[index];
    add('role', '', 'layerOrder', Array.from(patch.layerOrder.before, resolve), Array.from(patch.layerOrder.after, resolve));
  }
  return result;
}

const transforms = new Set(['x', 'y', 'scaleX', 'scaleY', 'rotation', 'visible', 'opacity']);

// Structural changes are available for inspection, never replayed over the live group tree.
export function recoveryPreview(role: RoleDocument, change: RecoveryChange) {
  const { target, field, id } = change;
  switch (target) {
    case 'head':
      return transforms.has(field) ? role.headLayer : null;
    case 'layer': {
      if (!transforms.has(field) && field !== 'name') return null;
      const byId = layerIndex(role.decorations);
      if (byId.size !== role.decorations.length) return null;
      const index = byId.get(id);
      return index === undefined ? null : role.decorations[index];
    }
    case 'group':
      return field === 'name' || field === 'visible' ? (role.groups.find(group => group.id === id) ?? null) : null;
    case 'role':
      return field === 'name' ? role : null;
    case 'partFrames':
    case 'partScales':
      return ['head', 'hand', 'foot', 'cape'].includes(field) ? role[target] : null;
    default:
      return null;
  }
}

export function restoreField(role: RoleDocument, change: RecoveryChange, expected: unknown, value: unknown): RoleDocument | null {
  const object = recoveryPreview(role, change);
  const { target, field } = change;
  if (
    !object ||
    Reflect.get(object, field) !== expected ||
    value === expected ||
    typeof value !== typeof expected ||
    !['number', 'string', 'boolean'].includes(typeof value) ||
    (typeof value === 'number' && !Number.isFinite(value)) ||
    (value !== change.before && value !== change.after)
  )
    return null;
  const next = { ...role, updatedAt: new Date().toISOString() };
  switch (target) {
    case 'layer':
      next.decorations = editDecorationArray(role.decorations, [change.id], layer => ({ ...layer, [field]: value }));
      break;
    case 'group':
      next.groups = role.groups.map(group => (group === object ? { ...group, [field]: value } : group));
      break;
    case 'head':
      next.headLayer = { ...role.headLayer, [field]: value };
      break;
    case 'role':
      return { ...next, [field]: value };
    case 'partFrames':
    case 'partScales':
      return { ...next, [target]: { ...role[target], [field]: value } };
    default:
      return null;
  }
  return next;
}

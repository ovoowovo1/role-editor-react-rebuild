import { describe, expect, it } from 'vitest';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { DECO_GROUP_IDENTITY, snapshotGroupSelection } from './decoGroupTransform';
import { decorationTransformsBetween, editDecorationArray } from './decorationEdits';
import {
  applyGroupTransformToSelectedRole,
  applySingleTransformPatchToSelectedRole,
  flipSelectedRole,
  nudgeSelectedRole
} from './editorGroupTransformCommands';
import { createHistoryIdPool, makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import { getFirstSelected } from './editorRoleUtils';
import { applyTransformUpdate } from './editorTransformUpdates';

function frozenRole() {
  const role = makeRoleDocument({
    positionRange: 60,
    decorations: [makeDecorationLayer('a'), makeDecorationLayer('b', { x: 10 }), makeDecorationLayer('c')],
    groups: [
      makeDecorationGroup('g', {
        members: [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ]
      })
    ]
  });
  role.decorations.forEach(Object.freeze);
  role.groups!.forEach(group => {
    Object.freeze(group.members);
    Object.freeze(group);
  });
  Object.freeze(role.decorations);
  Object.freeze(role.groups);
  Object.freeze(role);
  return role;
}

describe('immutable transform updates', () => {
  it('keeps other layers, groups and parts and does not mutate the previous document', () => {
    const role = frozenRole();
    const next = applyTransformUpdate(role, r => nudgeSelectedRole(r, ['a'], 1, 2));
    expect(next.decorations[0]).toMatchObject({ x: 1, y: 2 });
    expect(role.decorations[0]).toMatchObject({ x: 0, y: 0 });
    expect(next.decorations[1]).toBe(role.decorations[1]);
    expect(next.groups).toBe(role.groups);
    expect(next.headLayer).toBe(role.headLayer);
    expect(next.parts).toBe(role.parts);
  });

  it('keeps no-op documents and produces no history patch for equal, empty or clamped edits', () => {
    const role = frozenRole();
    for (const updater of [
      (r: typeof role) => nudgeSelectedRole(r, ['a'], 0, 0),
      (r: typeof role) => nudgeSelectedRole(r, ['missing'], 1, 0),
      (r: typeof role) => applySingleTransformPatchToSelectedRole(r, ['a'], { scale: 1, rotate: 360 })
    ]) {
      const next = applyTransformUpdate(role, updater);
      expect(next).toBe(role);
      expect(next.updatedAt).toBe(role.updatedAt);
      expect(makeRoleHistoryEntry(role, next, undefined, undefined, createHistoryIdPool())).toBeNull();
    }
    const boundary = makeRoleDocument({ positionRange: 60, decorations: [makeDecorationLayer('a', { x: 60 })] });
    expect(applyTransformUpdate(boundary, r => nudgeSelectedRole(r, ['a'], 10, 0))).toBe(boundary);
  });

  it('keeps sparse large transforms exact, including duplicate selections and legacy repeated IDs', () => {
    const decorations = Array.from({ length: 1000 }, (_, i) => makeDecorationLayer(String(i)));
    const role = makeRoleDocument({ decorations });
    const ids = ['999', '500', '999', 'missing'];
    const next = nudgeSelectedRole(role, ids, 2, -1);
    expect(next.updatedAt).toBe(role.updatedAt);
    expect(next.decorations[999]).toEqual({ ...decorations[999], x: 2, y: -1 });
    expect(next.decorations[500]).toEqual({ ...decorations[500], x: 2, y: -1 });
    expect(next.decorations[0]).toBe(decorations[0]);
    expect(decorationTransformsBetween(decorations, next.decorations)).toEqual([999, 500]);
    expect(getFirstSelected(next, ids)).toBe(next.decorations[500]);
    expect(getFirstSelected(next, ['missing'])).toBeUndefined();
    expect(nudgeSelectedRole(next, ids, 0, 0)).toBe(next);
    expect(nudgeSelectedRole(next, ['missing'], 2, 1)).toBe(next);
    const replaced = {
      ...next,
      decorations: editDecorationArray(next.decorations, ['999'], layer => ({ ...layer, id: 'replacement' }))
    };
    expect(getFirstSelected(replaced, ['999'])).toBeUndefined();
    expect(nudgeSelectedRole(replaced, ['999'], 1, 0)).toBe(replaced);
    expect(nudgeSelectedRole(replaced, ['replacement'], 1, 0).decorations[999].x).toBe(3);
    const duplicate = makeRoleDocument({ decorations: [...decorations, makeDecorationLayer('999')] });
    const flipped = flipSelectedRole(duplicate, ['999'], 'vertical');
    expect(flipped.decorations[999].scaleY).toBe(-1);
    expect(flipped.decorations[1000].scaleY).toBe(-1);
    expect(getFirstSelected(duplicate, ['999'])).toBe(duplicate.decorations[999]);
    expect(flipped.decorations[0]).toBe(decorations[0]);
    const dense = nudgeSelectedRole(
      role,
      decorations.map(layer => layer.id),
      1,
      0
    );
    expect(dense.decorations.every(layer => layer.x === 1)).toBe(true);
  });

  it('supports group transforms and flipping while retaining unselected layers', () => {
    const role = frozenRole();
    const snapshot = snapshotGroupSelection(role.decorations.slice(0, 2))!;
    const moved = applyTransformUpdate(role, r => applyGroupTransformToSelectedRole(r, ['a', 'b'], snapshot, { ...DECO_GROUP_IDENTITY, dx: 5 }));
    expect(moved.decorations.map(d => d.x)).toEqual([5, 15, 0]);
    expect(moved.decorations[2]).toBe(role.decorations[2]);
    const flipped = applyTransformUpdate(role, r => flipSelectedRole(r, ['a'], 'horizontal'));
    expect(flipped.decorations[0].scaleX).toBe(-1);
    expect(flipped.decorations[1]).toBe(role.decorations[1]);
  });
});

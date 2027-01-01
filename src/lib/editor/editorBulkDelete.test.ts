import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import type { RoleDocument } from '../../types/role';
import { referenceImageLayerToken } from '../../types/referenceImage';
import { applyRoleHistoryPatch, makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import { removeSelectedDecos } from './editorTransformUtils';
import { descendantLayerIdsForGroup, membersForGroup, withGroupMembers } from './groupTree';
import { layerIdsForRole, normalizeLayerOrder } from './layerOrdering';
import { reconcileReferenceImageLayerOrder } from './referenceImageModel';

/** Pre-optimization implementation for exact structural and duplicate-ID comparison. */
function removeSelectedBefore(role: RoleDocument, selectedIds: string[]): RoleDocument | null {
  const selected = new Set(selectedIds.filter(id => id !== HEAD_LAYER_ID));
  if (!selected.size) return null;
  const decorations = role.decorations.filter(deco => !selected.has(deco.id));
  if (decorations.length === role.decorations.length) return null;
  const layerOrder = normalizeLayerOrder(role.layerOrder, role.decorations).filter(id => id === HEAD_LAYER_ID || !selected.has(id));
  const validIds = new Set(decorations.map(deco => deco.id));
  validIds.add(HEAD_LAYER_ID);
  const groups = (role.groups ?? [])
    .map(group =>
      withGroupMembers(
        group,
        membersForGroup(group).filter(member => member.type === 'group' || (validIds.has(member.id) && !selected.has(member.id)))
      )
    )
    .filter(group => {
      const descendants = group.members.flatMap(member => (member.type === 'group' ? descendantLayerIdsForGroup(role.groups ?? [], member.id) : [member.id]));
      return descendants.length >= 2;
    });
  return {
    ...role,
    decorations,
    layerOrder,
    groups,
    updatedAt: new Date().toISOString()
  };
}

describe('keyboard bulk decoration deletion', () => {
  it('keeps the same empty group list for an ungrouped keyboard deletion', () => {
    const before = makeRoleDocument({
      decorations: ['a', 'b', 'c'].map(id => makeDecorationLayer(id)),
      layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c']
    });
    const after = removeSelectedDecos(before, ['b'])!;
    expect(after.groups).toBe(before.groups);
    expect(after.layerOrder).toEqual(['a', HEAD_LAYER_ID, 'c']);
    expect(after.decorations).toEqual([before.decorations[0], before.decorations[2]]);
    const missingGroups = { ...before };
    delete (missingGroups as Partial<RoleDocument>).groups;
    expect(removeSelectedDecos(missingGroups, ['b'])?.groups).toEqual([]);
    const legacy = { ...before };
    delete (legacy as Partial<RoleDocument>).layerOrder;
    expect(removeSelectedDecos(legacy, ['b'])?.groups).toEqual([]);
    expect(removeSelectedDecos(legacy, ['b'])?.groups).not.toBe(before.groups);
  });

  it('keeps the old nested expansion, counts every duplicate above head, and preserves head', () => {
    const role = makeRoleDocument({
      decorations: ['dup', 'a', 'dup', 'b', 'dup', 'c'].map(id => makeDecorationLayer(id)),
      layerOrder: ['dup', 'a', 'dup', 'b', HEAD_LAYER_ID, 'dup', 'c'],
      groups: [
        makeDecorationGroup('parent', {
          members: [
            { type: 'group', id: 'child' },
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'missing' }
          ]
        }),
        makeDecorationGroup('child', {
          members: [
            { type: 'layer', id: 'dup' },
            { type: 'layer', id: 'b' },
            { type: 'layer', id: 'c' }
          ]
        })
      ]
    });
    const selected = ['dup', 'dup', 'missing', HEAD_LAYER_ID];
    const before = removeSelectedBefore(role, selected);
    const after = removeSelectedDecos(role, selected);
    expect(after).not.toBeNull();
    expect(after).toEqual({ ...before, updatedAt: after?.updatedAt });
    expect(after?.decorations.map(layer => layer.id)).toEqual(['a', 'b', 'c']);
    expect(after?.layerOrder).toEqual(['a', 'b', HEAD_LAYER_ID, 'c']);
    expect(after?.headLayer).toBe(role.headLayer);
    expect(after?.groups.map(group => group.members)).toEqual([
      [
        { type: 'group', id: 'child' },
        { type: 'layer', id: 'a' }
      ],
      [
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'c' }
      ]
    ]);
    expect(removeSelectedDecos(role, [HEAD_LAYER_ID, 'missing'])).toBeNull();
  });

  it('matches the old group walk for a cyclic legacy graph', () => {
    const role = makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd'].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('g1', {
          members: [
            { type: 'group', id: 'g2' },
            { type: 'layer', id: 'a' }
          ]
        }),
        makeDecorationGroup('g2', {
          members: [
            { type: 'group', id: 'g1' },
            { type: 'layer', id: 'b' }
          ]
        }),
        makeDecorationGroup('g3', {
          members: [
            { type: 'group', id: 'g2' },
            { type: 'layer', id: 'missing' }
          ]
        })
      ]
    });
    const selected = ['b', 'd'];
    const before = removeSelectedBefore(role, selected);
    const after = removeSelectedDecos(role, selected);
    expect(after).not.toBeNull();
    expect(after).toEqual({ ...before, updatedAt: after?.updatedAt });
  });

  it.each([90, 250])('preserves nested deletion and full history with %i nesting levels', depth => {
    const decorations = Array.from({ length: 1100 }, (_, i) => makeDecorationLayer(`d${i}`));
    const groups = Array.from({ length: depth }, (_, i) =>
      makeDecorationGroup(`g${i}`, {
        members:
          i === depth - 1
            ? Array.from({ length: 1000 }, (_, j) => ({ type: 'layer' as const, id: `d${j}` }))
            : [
                { type: 'group', id: `g${i + 1}` },
                { type: 'layer', id: 'd0' }
              ]
      })
    );
    const role = makeRoleDocument({ decorations, groups });
    const selected = ['d0', 'd1', 'd1099', HEAD_LAYER_ID];
    const before = removeSelectedBefore(role, selected),
      after = removeSelectedDecos(role, selected);
    expect(after).not.toBeNull();
    expect(after).toEqual({ ...before, updatedAt: after?.updatedAt });
    if (!after) throw new Error('Expected a deletion');
    const history = makeRoleHistoryEntry(role, after, selected, []);
    if (history?.kind !== 'patch') throw new Error('Expected a history patch');
    const undo = applyRoleHistoryPatch(after, history.patch, 'before');
    expect(undo).toEqual(role);
    expect(applyRoleHistoryPatch(undo, history.patch, 'after')).toEqual(after);
  });

  it('keeps legacy original nested count with overlapping and deleted descendants', () => {
    const role = makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd', 'e'].map(id => makeDecorationLayer(id)),
      groups: [
        makeDecorationGroup('root', {
          members: [
            { type: 'group', id: 'child' },
            { type: 'group', id: 'child' },
            { type: 'layer', id: 'c' }
          ]
        }),
        makeDecorationGroup('child', {
          members: [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'b' },
            { type: 'layer', id: 'missing' }
          ]
        }),
        makeDecorationGroup('orphan', {
          members: [
            { type: 'group', id: 'missing' },
            { type: 'layer', id: 'd' }
          ]
        })
      ]
    });
    const selected = ['a', 'b', 'c', 'e'];
    const before = removeSelectedBefore(role, selected),
      after = removeSelectedDecos(role, selected);
    expect(after).toEqual({ ...before, updatedAt: after?.updatedAt });
    expect(after?.groups.map(group => group.id)).toEqual(['root']);
  });

  it('keeps selection history and image order through bulk delete, undo and redo', () => {
    const before = makeRoleDocument({
      decorations: ['a', 'b', 'c', 'd', 'e'].map(id => makeDecorationLayer(id)),
      layerOrder: ['a', 'b', 'c', HEAD_LAYER_ID, 'd', 'e']
    });
    const selection = ['b', 'd', HEAD_LAYER_ID];
    const after = removeSelectedDecos(before, selection);
    if (!after) throw new Error('Expected a deletion.');
    const history = makeRoleHistoryEntry(before, after, selection, []);
    if (history?.kind !== 'patch') throw new Error('Expected a history patch.');
    expect(history.selectionIds).toEqual(selection);
    expect(history.inverseSelectionIds).toEqual([]);

    const image = referenceImageLayerToken('ref');
    const imageIds = new Set(['ref']);
    const renderOrder = (role: RoleDocument) => layerIdsForRole(role).reverse();
    const beforeOrder = ['e', 'd', HEAD_LAYER_ID, image, 'c', 'b', 'a'];
    const afterOrder = reconcileReferenceImageLayerOrder(beforeOrder, renderOrder(after), imageIds);
    expect(afterOrder).toEqual(['e', HEAD_LAYER_ID, image, 'c', 'a']);
    const undone = applyRoleHistoryPatch(after, history.patch, 'before');
    expect(undone).toEqual(before);
    expect(reconcileReferenceImageLayerOrder(afterOrder, renderOrder(undone), imageIds)).toEqual(beforeOrder);
    const redone = applyRoleHistoryPatch(undone, history.patch, 'after');
    expect(redone).toEqual(after);
    expect(reconcileReferenceImageLayerOrder(beforeOrder, renderOrder(redone), imageIds)).toEqual(afterOrder);
  });
});

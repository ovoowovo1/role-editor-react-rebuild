import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import {
  applyDecorationTransformTarget,
  applyTranslateDelta,
  captureDecorationTransforms,
  cloneHistoryEntry,
  removeSelectedDecos,
  sameTransformTarget,
  validSelectionIds
} from './editorTransformUtils';
import { applyRoleHistoryPatch, createHistoryIdPool, createRoleHistoryPatch, makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import { HISTORY_LIMIT, sameRole } from './editorHistoryTypes';
import { createGlobalHistoryState, popGlobalUndo, pushGlobalHistoryEntry } from './globalHistoryCore';

function layer(id: string, patch: Partial<DecorationLayer> = {}): DecorationLayer {
  return {
    id,
    code: id,
    assetId: id,
    name: id,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    visible: true,
    opacity: 1,
    ...patch
  };
}

function group(id: string, members: DecorationGroup['members']): DecorationGroup {
  return {
    id,
    name: id,
    members,
    visible: true
  };
}

function role(patch: Partial<RoleDocument> = {}): RoleDocument {
  const decorations = patch.decorations ?? [layer('a'), layer('b'), layer('c')];
  const defaultOrder = [...decorations.slice(0, 2).map(item => item.id), HEAD_LAYER_ID, ...decorations.slice(2).map(item => item.id)];
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: patch.layerOrder ?? defaultOrder,
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('editor transform history', () => {
  it('compares persisted role fields without serializing updatedAt', () => {
    const before = role();
    expect(sameRole(before, { ...before, updatedAt: 'later' })).toBe(true);
    expect(sameRole(before, { ...before, name: 'changed', updatedAt: 'later' })).toBe(false);
    expect(sameRole(before, { ...before, schemaVersion: 2 } as unknown as RoleDocument)).toBe(false);
    expect(sameRole(before, { ...before, camp: 'royal' })).toBe(false);
    expect(sameRole(before, { ...before, gender: 'female' })).toBe(false);
    expect(sameRole(before, { ...before, positionRange: 99 })).toBe(false);
    expect(sameRole(before, { ...before, parts: { ...before.parts, hand: 'other' } })).toBe(false);
    expect(sameRole(before, { ...before, partFrames: { ...before.partFrames, head: 2 } })).toBe(false);
    expect(sameRole(before, { ...before, partScales: { ...before.partScales, cape: 2 } })).toBe(false);
    expect(sameRole(before, { ...before, headLayer: { ...before.headLayer, opacity: 0.5 } })).toBe(false);
    expect(sameRole(before, { ...before, decorations: [layer('a'), layer('c')] })).toBe(false);
    expect(
      sameRole(before, {
        ...before,
        groups: [{ id: 'g', name: 'g', members: [{ type: 'layer', id: 'a' }], visible: true }]
      })
    ).toBe(false);
  });

  it('applies translation only to real selected decoration ids', () => {
    const current = role({ decorations: [layer('a', { x: 1, y: 2 }), layer('b', { x: 3, y: 4 })] });

    const next = applyTranslateDelta(current, ['a', HEAD_LAYER_ID], 2.25, -1.25);

    expect(next.decorations[0]).toMatchObject({ x: 3.25, y: 0.75 });
    expect(next.decorations[1]).toMatchObject({ x: 3, y: 4 });
    expect(applyTranslateDelta(current, ['a'], 0, 0)).toBe(current);
  });

  it('captures and reapplies decoration transform snapshots', () => {
    const current = role({ decorations: [layer('a', { x: 1, rotation: 30 }), layer('b', { y: 2 })] });
    const target = captureDecorationTransforms(current, ['b', 'a', HEAD_LAYER_ID]);

    const changed = role({ decorations: [layer('a', { x: 99 }), layer('b', { y: 99 })] });
    const restored = applyDecorationTransformTarget(changed, target);

    expect(target.map(item => item.id)).toEqual(['a', 'b']);
    expect(restored.decorations[0]).toMatchObject({ x: 1, rotation: 30 });
    expect(restored.decorations[1]).toMatchObject({ y: 2 });
    expect(sameTransformTarget(target, captureDecorationTransforms(restored, ['a', 'b']))).toBe(true);
  });

  it('removes selected decorations, shifts head index, and prunes invalid groups', () => {
    const current = role({
      groups: [
        group('g1', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ]
    });

    const next = removeSelectedDecos(current, ['a']);

    expect(next?.decorations.map(item => item.id)).toEqual(['b', 'c']);
    expect(next?.layerOrder).toEqual(['b', HEAD_LAYER_ID, 'c']);
    expect(next?.groups).toEqual([]);
    expect(removeSelectedDecos(current, [HEAD_LAYER_ID])).toBeNull();
  });

  it('keeps valid unique selection ids including head', () => {
    expect(validSelectionIds(role(), ['a', 'missing', HEAD_LAYER_ID, 'a', 'b'])).toEqual(['a', HEAD_LAYER_ID, 'b']);
  });

  it('validates sparse selections in their original order on large roles', () => {
    const current = role({ decorations: Array.from({ length: 100 }, (_, index) => layer(`layer-${index}`)) });
    expect(validSelectionIds(current, ['layer-99', 'missing', HEAD_LAYER_ID, 'layer-0', 'layer-99'])).toEqual(['layer-99', HEAD_LAYER_ID, 'layer-0']);
    expect(validSelectionIds(current, [HEAD_LAYER_ID, HEAD_LAYER_ID])).toEqual([HEAD_LAYER_ID]);
    expect(validSelectionIds(current, [])).toEqual([]);
  });

  it('bounds unified history and future entries to the history limit', () => {
    let state = createGlobalHistoryState();
    for (let index = 0; index < HISTORY_LIMIT + 5; index += 1) {
      state = pushGlobalHistoryEntry(state, {
        domain: 'role',
        entry: makeRoleHistoryEntry(role({ name: `past-${index}` }), role())!
      });
    }

    expect(state.past).toHaveLength(HISTORY_LIMIT);
    const first = state.past[0];
    expect(first.domain === 'role' && first.entry.kind === 'patch' && first.entry.patch.name?.before).toBe('past-5');

    const undone = popGlobalUndo(state, entry => entry);
    expect(undone.applied).toBe(true);
    expect(undone.state.future).toHaveLength(1);
  });

  it('stores visibility changes as compact typed arrays without a full role snapshot', () => {
    const before = role({ decorations: [layer('a'), layer('b'), layer('c')] });
    const after = role({
      decorations: [layer('a', { visible: false }), layer('b'), layer('c', { visible: false })]
    });
    const patch = createRoleHistoryPatch(before, after, createHistoryIdPool());

    expect(patch).not.toBeNull();
    expect(patch).not.toHaveProperty('role');
    expect(patch?.decorations.fields).toEqual([]);
    expect(patch?.decorations.presence).toEqual([]);
    expect(patch?.decorations.visibility?.indices).toBeInstanceOf(Uint32Array);
    expect(Array.from(patch!.decorations.visibility!.indices, index => patch!.idPool.ids[index])).toEqual(['a', 'c']);
    expect(patch?.decorations.visibility?.before).toEqual(new Uint8Array([1, 1]));
    expect(patch?.decorations.visibility?.after).toEqual(new Uint8Array([0, 0]));
  });

  it('round-trips visibility, head, scalar, structural, and group changes through a patch', () => {
    const before = role({
      name: 'before',
      layerOrder: ['a', HEAD_LAYER_ID, 'b'],
      headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
      decorations: [layer('a'), layer('b')],
      groups: [
        group('parent', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ]
    });
    const after = role({
      name: 'after',
      layerOrder: [HEAD_LAYER_ID, 'b', 'c'],
      headLayer: { x: 3, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: false, opacity: 1 },
      decorations: [layer('b', { x: 8 }), layer('c', { visible: false })],
      groups: [group('parent', [{ type: 'layer', id: 'b' }]), group('child', [{ type: 'layer', id: 'c' }])]
    });
    const patch = createRoleHistoryPatch(before, after, createHistoryIdPool());

    expect(patch).not.toBeNull();
    const restoredBefore = applyRoleHistoryPatch(after, patch!, 'before');
    const restoredAfter = applyRoleHistoryPatch(restoredBefore, patch!, 'after');
    expect(restoredBefore).toEqual(before);
    expect(restoredAfter).toEqual(after);
  });

  it('stores sparse field edits without interning unrelated IDs and preserves unchanged references', () => {
    const before = role({ groups: [group('g', [{ type: 'layer', id: 'a' }])] });
    const after = {
      ...before,
      decorations: [before.decorations[0], { ...before.decorations[1], x: 4, visible: false }, before.decorations[2]]
    };
    const patch = createRoleHistoryPatch(before, after)!;
    expect(patch.idPool.ids).toEqual(['b']);
    expect(patch.decorations.order).toBeNull();

    const undone = applyRoleHistoryPatch(after, patch, 'before');
    const redone = applyRoleHistoryPatch(undone, patch, 'after');
    expect(undone).toEqual(before);
    expect(redone).toEqual(after);
    expect(redone.decorations[0]).toBe(before.decorations[0]);
    expect(redone.decorations[2]).toBe(before.decorations[2]);
    expect(redone.groups).toBe(before.groups);
  });

  it('round-trips reorder-only edits that retain item references', () => {
    const before = role({
      groups: [group('g1', [{ type: 'layer', id: 'a' }]), group('g2', [{ type: 'layer', id: 'b' }])]
    });
    const after = {
      ...before,
      decorations: before.decorations.slice().reverse(),
      groups: before.groups.slice().reverse()
    };
    const patch = createRoleHistoryPatch(before, after)!;
    expect(patch.decorations.fields).toEqual([]);
    expect(patch.groups.fields).toEqual([]);
    expect(patch.decorations.order).not.toBeNull();
    expect(patch.groups.order).not.toBeNull();
    expect(applyRoleHistoryPatch(after, patch, 'before')).toEqual(before);
    expect(applyRoleHistoryPatch(before, patch, 'after')).toEqual(after);
  });

  it('keeps collection identities on scalar-only history changes', () => {
    const before = role();
    const after = { ...before, name: 'new name' };
    const patch = createRoleHistoryPatch(before, after)!;
    expect(patch.idPool.ids).toEqual([]);
    const undone = applyRoleHistoryPatch(after, patch, 'before');
    expect(undone).toEqual(before);
    expect(undone.decorations).toBe(before.decorations);
    expect(undone.groups).toBe(before.groups);
  });

  it('does not create a patch for updatedAt-only changes', () => {
    const before = role({ updatedAt: 'before' });
    const after = role({ updatedAt: 'after' });

    expect(createRoleHistoryPatch(before, after)).toBeNull();
  });

  it('shares patch selection arrays when entries are cloned for history', () => {
    const selectionIds = ['a', 'b'];
    const entry = makeRoleHistoryEntry(role(), role({ name: 'next' }), selectionIds, selectionIds)!;
    const cloned = cloneHistoryEntry(entry);

    expect(cloned.kind).toBe('patch');
    if (cloned.kind === 'patch') expect(cloned.selectionIds).toBe(selectionIds);
  });

  it('keeps 10,000-layer visibility history compact across 200 entries', () => {
    const layerCount = 10_000;
    const historyCount = 200;
    const pool = createHistoryIdPool();
    let before = role({
      decorations: Array.from({ length: layerCount }, (_, index) => layer(`layer-${index}`))
    });
    const patches = [];

    for (let historyIndex = 0; historyIndex < historyCount; historyIndex += 1) {
      const visible = historyIndex % 2 === 1;
      const after = {
        ...before,
        decorations: before.decorations.map(item => ({ ...item, visible })),
        updatedAt: `history-${historyIndex}`
      };
      const patch = createRoleHistoryPatch(before, after, pool);
      expect(patch).not.toBeNull();
      patches.push(patch!);
      before = after;
    }

    expect(pool.ids).toHaveLength(layerCount);
    expect(new Set(patches.map(patch => patch.idPool)).size).toBe(1);
    expect(patches.every(patch => patch.decorations.fields.length === 0)).toBe(true);
    expect(patches.every(patch => patch.decorations.presence.length === 0)).toBe(true);
    expect(patches.every(patch => patch.decorations.visibility?.indices.length === layerCount)).toBe(true);
    expect(patches.every(patch => !('role' in patch))).toBe(true);

    const compactVisibilityBytes = patches.reduce(
      (total, patch) =>
        total +
        (patch.decorations.visibility?.indices.byteLength ?? 0) +
        (patch.decorations.visibility?.before.byteLength ?? 0) +
        (patch.decorations.visibility?.after.byteLength ?? 0),
      0
    );
    expect(compactVisibilityBytes).toBe(layerCount * historyCount * (Uint32Array.BYTES_PER_ELEMENT + 2));
  });
});

it('keeps field-by-field layer equality, even for shared malformed records', () => {
  const first = layer('a');
  const base = role({ decorations: [first] });
  const changes: Partial<DecorationLayer>[] = [
    { id: 'another' },
    { code: 'another' },
    { assetId: 'another' },
    { name: 'another' },
    { x: 42 },
    { y: 42 },
    { scaleX: 2 },
    { scaleY: 2 },
    { rotation: 45 },
    { visible: false },
    { opacity: 0.5 }
  ];
  expect(sameRole(base, { ...base, decorations: [{ ...first }] })).toBe(true);
  for (const change of changes) {
    expect(sameRole(base, { ...base, decorations: [{ ...first, ...change }] })).toBe(false);
  }
  const invalid = role({ decorations: [{ ...first, x: Number.NaN }] });
  expect(sameRole(invalid, { ...invalid })).toBe(false);
});

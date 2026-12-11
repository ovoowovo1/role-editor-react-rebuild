import { describe, expect, it } from 'vitest';
import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { reorderGroupWithoutUngrouping } from './editorGroupReorder';

function layer(id: string): DecorationLayer {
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
    opacity: 1
  };
}

function group(id: string, members: NonNullable<DecorationGroup['members']>): DecorationGroup {
  return {
    id,
    name: id,
    members,
    visible: true
  };
}

function role(patch: Partial<RoleDocument> = {}): RoleDocument {
  const decorations = patch.decorations ?? [layer('a'), layer('b'), layer('c'), layer('d')];
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'x',
    gender: 'male',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 0, hand: 0, foot: 0, cape: 0 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: patch.layerOrder ?? [...decorations.map((item) => item.id), HEAD_LAYER_ID],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [
      group('g1', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ]),
      group('g2', [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' }
      ])
    ],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('editor group reorder', () => {
  it('moves a group as a contiguous decoration block', () => {
    const next = reorderGroupWithoutUngrouping(
      role(),
      `${GROUP_ROW_PREFIX}g1`,
      `${GROUP_ROW_PREFIX}g2`,
      { placement: 'after' }
    );

    expect(next?.decorations.map((item) => item.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(next?.groups.map((item) => item.members)).toEqual([
      [{ type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }],
      [{ type: 'layer', id: 'c' }, { type: 'layer', id: 'd' }]
    ]);
  });

  it('can move a group across the head row and updates layerOrder', () => {
    const next = reorderGroupWithoutUngrouping(
      role({ layerOrder: ['a', 'b', HEAD_LAYER_ID, 'c', 'd'] }),
      `${GROUP_ROW_PREFIX}g2`,
      HEAD_ROW_ID,
      { placement: 'before' }
    );

    expect(next?.decorations.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(next?.layerOrder).toEqual(['a', 'b', 'c', 'd', HEAD_LAYER_ID]);

    const after = reorderGroupWithoutUngrouping(
      role({ layerOrder: ['a', 'b', HEAD_LAYER_ID, 'c', 'd'] }),
      `${GROUP_ROW_PREFIX}g1`,
      HEAD_ROW_ID,
      { placement: 'after' }
    );

    expect(after?.decorations.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(after?.layerOrder).toEqual([HEAD_LAYER_ID, 'a', 'b', 'c', 'd']);
  });

  it('keeps default direction and the outer boundary for interleaved group members', () => {
    const input = role({ decorations: ['a', 'c', 'b', 'd'].map(layer) });
    const forward = reorderGroupWithoutUngrouping(input, `${GROUP_ROW_PREFIX}g1`, `${GROUP_ROW_PREFIX}g2`);
    const backward = reorderGroupWithoutUngrouping(input, `${GROUP_ROW_PREFIX}g2`, `${GROUP_ROW_PREFIX}g1`);
    expect(forward?.decorations.map((item) => item.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(backward?.decorations.map((item) => item.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(input.decorations.map((item) => item.id)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('returns null for join-group intent or invalid active rows', () => {
    expect(reorderGroupWithoutUngrouping(role(), `${GROUP_ROW_PREFIX}g1`, `${GROUP_ROW_PREFIX}g2`, { intent: 'join-group' })).toBeNull();
    expect(reorderGroupWithoutUngrouping(role(), 'a', `${GROUP_ROW_PREFIX}g2`)).toBeNull();
  });
});

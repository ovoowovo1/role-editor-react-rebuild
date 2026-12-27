import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { decorationTransformsBetween, editDecorations } from './decorationEdits';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import {
  addSoloLayers,
  ancestorGroupIdsWithLockedDescendants,
  applySoloVisibilityToRole,
  clearAllSolo,
  createEmptyLayerViewState,
  groupContainsLockedDescendant,
  resolveEffectiveLocksForRole,
  resolveLayerViewState,
  toggleLockGroup,
  toggleLockLayer,
  toggleLockReferenceImage,
  toggleSoloGroup,
  toggleSoloLayer,
  unlockAllLayers
} from './layerViewState';

describe('layerViewState', () => {
  it('solos single and stacked layers without mutating the source role', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { visible: true }),
        makeDecorationLayer('b', { visible: false }),
        makeDecorationLayer('c', { visible: true })
      ]
    });
    let state = createEmptyLayerViewState();
    state = toggleSoloLayer(state, 'a');
    state = toggleSoloLayer(state, 'b');

    const resolved = resolveLayerViewState(role, state);
    expect(resolved.isSoloActive).toBe(true);
    expect(resolved.soloCount).toBe(2);

    const stageRole = applySoloVisibilityToRole(role, resolved);
    expect(stageRole.decorations.map((d) => [d.id, d.visible])).toEqual([
      ['a', true],
      ['b', true], // directly soloed hidden layer becomes visible
      ['c', false]
    ]);
    expect(stageRole.headLayer.visible).toBe(false);

    // Original role document is untouched
    expect(role.decorations.map((d) => [d.id, d.visible])).toEqual([
      ['a', true],
      ['b', false],
      ['c', true]
    ]);
    expect(role.headLayer.visible).toBe(true);
  });

  it('solos nested groups and respects individually hidden children when group is visible', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { visible: true }),
        makeDecorationLayer('b', { visible: false }),
        makeDecorationLayer('c', { visible: true }),
        makeDecorationLayer('outside', { visible: true })
      ],
      groups: [
        makeDecorationGroup('g-parent', {
          name: 'Parent',
          visible: true,
          members: [
            { type: 'layer', id: 'a' },
            { type: 'group', id: 'g-child' }
          ]
        }),
        makeDecorationGroup('g-child', {
          name: 'Child',
          visible: true,
          members: [
            { type: 'layer', id: 'b' },
            { type: 'layer', id: 'c' },
            { type: 'layer', id: HEAD_LAYER_ID }
          ]
        })
      ]
    });

    const state = toggleSoloGroup(createEmptyLayerViewState(), 'g-parent');
    const resolved = resolveLayerViewState(role, state);
    expect(resolved.effectiveSoloGroupIds.has('g-parent')).toBe(true);
    expect(resolved.effectiveSoloGroupIds.has('g-child')).toBe(true);
    expect(resolved.effectiveSoloLayerIds.has(HEAD_LAYER_ID)).toBe(true);

    const stageRole = applySoloVisibilityToRole(role, resolved);
    expect(stageRole.decorations.map((d) => [d.id, d.visible])).toEqual([
      ['a', true],
      ['b', false], // hidden child inside visible soloed group stays hidden
      ['c', true],
      ['outside', false]
    ]);
    expect(stageRole.headLayer.visible).toBe(true);
  });

  it('forces visibility when soloing a hidden group', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { visible: false }),
        makeDecorationLayer('b', { visible: true })
      ],
      groups: [
        makeDecorationGroup('g-hidden', {
          name: 'Hidden Group',
          visible: false,
          members: [{ type: 'layer', id: 'a' }]
        })
      ]
    });

    const state = toggleSoloGroup(createEmptyLayerViewState(), 'g-hidden');
    const resolved = resolveLayerViewState(role, state);
    const stageRole = applySoloVisibilityToRole(role, resolved);
    expect(stageRole.decorations.map((d) => [d.id, d.visible])).toEqual([
      ['a', true],
      ['b', false]
    ]);
  });

  it('automatically exits solo when all soloed items are removed', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')]
    });
    const state = addSoloLayers(createEmptyLayerViewState(), ['deleted-layer', 'deleted-other']);
    const resolved = resolveLayerViewState(role, state);
    expect(resolved.isSoloActive).toBe(false);
    expect(resolved.soloCount).toBe(0);
    expect(applySoloVisibilityToRole(role, resolved)).toBe(role);
  });

  it('resolves inherited locks from nested locked groups and reference images', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a'),
        makeDecorationLayer('b'),
        makeDecorationLayer('c')
      ],
      groups: [
        makeDecorationGroup('g-parent', {
          name: 'Parent',
          visible: true,
          members: [
            { type: 'layer', id: 'a' },
            { type: 'group', id: 'g-child' }
          ]
        }),
        makeDecorationGroup('g-child', {
          name: 'Child',
          visible: true,
          members: [
            { type: 'layer', id: 'b' },
            { type: 'layer', id: HEAD_LAYER_ID }
          ]
        })
      ]
    });

    let state = createEmptyLayerViewState();
    state = toggleLockGroup(state, 'g-parent');
    state = toggleLockLayer(state, 'b'); // also explicitly locked
    state = toggleLockReferenceImage(state, 'ref-1');
    state = toggleLockReferenceImage(state, 'ref-missing');

    const resolved = resolveLayerViewState(role, state, [{ id: 'ref-1' }]);
    expect(resolved.hasAnyLocked).toBe(true);
    expect(resolved.activeLockedGroupIds).toEqual(new Set(['g-parent']));
    expect(resolved.effectiveLockedGroupIds).toEqual(new Set(['g-parent', 'g-child']));
    expect(resolved.inheritedLockedGroupIds).toEqual(new Set(['g-child']));
    expect(resolved.effectiveLockedLayerIds).toEqual(new Set(['a', 'b', HEAD_LAYER_ID]));
    expect(resolved.inheritedLockedLayerIds).toEqual(new Set(['a', HEAD_LAYER_ID]));
    expect(resolved.activeLockedReferenceImageIds).toEqual(new Set(['ref-1']));
    expect(resolved.lockedCount).toBe(3); // g-parent, b, ref-1

    const roleOnlyLocks = resolveEffectiveLocksForRole(role, state);
    expect(roleOnlyLocks.effectiveLockedLayerIds).toEqual(new Set(['a', 'b', HEAD_LAYER_ID]));
    expect(roleOnlyLocks.effectiveLockedGroupIds).toEqual(new Set(['g-parent', 'g-child']));

    const unlocked = unlockAllLayers(state);
    expect(resolveLayerViewState(role, unlocked, [{ id: 'ref-1' }]).hasAnyLocked).toBe(false);

    const clearedSolo = clearAllSolo(toggleSoloLayer(state, 'a'));
    expect(clearedSolo.soloLayerIds.size).toBe(0);
    expect(clearedSolo.soloGroupIds.size).toBe(0);
  });

  it('records incremental transform provenance when applying solo visibility', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { visible: true }),
        makeDecorationLayer('b', { visible: true }),
        makeDecorationLayer('c', { visible: true })
      ]
    });
    const resolved = resolveLayerViewState(role, toggleSoloLayer(createEmptyLayerViewState(), 'b'));
    const stageRole = applySoloVisibilityToRole(role, resolved);
    expect(decorationTransformsBetween(role.decorations, stageRole.decorations)).toEqual([0, 2]);

    const moved = editDecorations(role, ['b'], (deco) => ({ ...deco, x: deco.x + 15 }));
    const stageMoved = applySoloVisibilityToRole(moved, resolved);
    expect(stageMoved.decorations.map((d) => ({ id: d.id, x: d.x, visible: d.visible }))).toEqual([
      { id: 'a', x: 0, visible: false },
      { id: 'b', x: 15, visible: true },
      { id: 'c', x: 0, visible: false }
    ]);
    expect(decorationTransformsBetween(stageRole.decorations, stageMoved.decorations)).toEqual([1]);
  });

  it('detects unlocked ancestor groups containing locked child layers or subgroups', () => {
    const groups = [
      makeDecorationGroup('g-root', {
        name: 'Root',
        visible: true,
        members: [
          { type: 'group', id: 'g-child' },
          { type: 'layer', id: 'a' }
        ]
      }),
      makeDecorationGroup('g-child', {
        name: 'Child',
        visible: true,
        members: [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ]
      })
    ];
    const lockedLayers = new Set(['b']);
    expect(groupContainsLockedDescendant(groups, 'g-child', lockedLayers)).toBe(true);
    expect(groupContainsLockedDescendant(groups, 'g-root', lockedLayers)).toBe(true);
    expect(ancestorGroupIdsWithLockedDescendants(groups, lockedLayers)).toEqual(new Set(['g-child', 'g-root']));
    expect(ancestorGroupIdsWithLockedDescendants(groups, undefined, new Set(['g-child']))).toEqual(new Set(['g-root']));
  });
});

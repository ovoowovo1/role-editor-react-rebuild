import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  addSoloLayers,
  createEmptyLayerViewState,
  resolveLayerViewState,
  toggleSoloLayer
} from '../lib/editor/layerViewState';
import { makeDecorationLayer, makeRoleDocument } from '../test/roleFixtures';
import {
  findAutoSoloAddedLayerIds,
  useLayerViewStateStore,
  useResolvedLayerViewState,
  type LayerViewStateStore
} from './useLayerViewState';

describe('useLayerViewState', () => {
  it('identifies newly added layers for auto-solo while solo is active', () => {
    const roleWithNew = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a'),
        makeDecorationLayer('b'),
        makeDecorationLayer('c')
      ]
    });
    const state = toggleSoloLayer(createEmptyLayerViewState(), 'a');
    const resolved = resolveLayerViewState(roleWithNew, state);

    expect(
      findAutoSoloAddedLayerIds(new Set(['a', 'b']), new Set(['a', 'b', 'c']), true, resolved)
    ).toEqual(['c']);

    const nextState = addSoloLayers(state, ['c']);
    expect(resolveLayerViewState(roleWithNew, nextState).effectiveSoloLayerIds).toEqual(
      new Set(['a', 'c'])
    );
  });

  it('does not auto-solo layers when solo was not active or just reset', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')]
    });
    const soloResolved = resolveLayerViewState(
      role,
      toggleSoloLayer(createEmptyLayerViewState(), 'a')
    );

    expect(
      findAutoSoloAddedLayerIds(new Set(['a']), new Set(['a', 'b']), false, soloResolved)
    ).toEqual([]);

    const inactiveResolved = resolveLayerViewState(role, createEmptyLayerViewState());
    expect(
      findAutoSoloAddedLayerIds(new Set(['a']), new Set(['a', 'b']), true, inactiveResolved)
    ).toEqual([]);
  });

  it('exposes store reset flag consumption and resolved state cleanly', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')]
    });
    let capturedStore!: LayerViewStateStore;
    let isSoloActive = true;

    function Harness() {
      const store = useLayerViewStateStore();
      const resolved = useResolvedLayerViewState(role, [], store);
      capturedStore = store;
      isSoloActive = resolved.isSoloActive;
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    expect(isSoloActive).toBe(false);
    expect(capturedStore.consumeResetFlag()).toBe(false);
    capturedStore.resetViewState();
    expect(capturedStore.consumeResetFlag()).toBe(true);
    expect(capturedStore.consumeResetFlag()).toBe(false);
  });
});

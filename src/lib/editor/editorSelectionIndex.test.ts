import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer } from '../../test/roleFixtures';
import { rememberDecorationTransforms } from './decorationEdits';
import { updateDecorationArray } from './persistentDecorationArray';
import { decorationSelectionIndex, orderedIndexedDecorations, retainEqualArray, stableIndexedSelectionIds, validIndexedLayerIds } from './editorSelectionIndex';

describe('selection index', () => {
  const layers = Array.from({ length: 20 }, (_, i) => makeDecorationLayer(String(i)));
  it('reuses membership and ordering through transforms, but rebuilds for reorder, add and remove', () => {
    const index = decorationSelectionIndex(layers);
    const moved = layers.map(layer => ({ ...layer, x: 10 }));
    expect(decorationSelectionIndex(moved, index)).toBe(index);
    for (const changed of [[...layers].reverse(), layers.slice(1), [...layers, makeDecorationLayer('new')]]) {
      expect(decorationSelectionIndex(changed, index)).not.toBe(index);
    }
    expect(orderedIndexedDecorations(moved, index, ['2', '0', '2', 'missing', HEAD_LAYER_ID])).toEqual([moved[0], moved[2]]);
  });

  it('keeps valid head selection, first fallback semantics and document ordering for select-all', () => {
    const index = decorationSelectionIndex(layers);
    expect(validIndexedLayerIds(index, [HEAD_LAYER_ID, 'missing', '0'])).toEqual([HEAD_LAYER_ID, '0']);
    expect(stableIndexedSelectionIds(index, [], false, ['0'])).toEqual([]);
    expect(stableIndexedSelectionIds(index, [], true, [], ['2'])).toEqual(['2']);
    expect(stableIndexedSelectionIds(index, [], true, ['missing'], ['2'])).toEqual([]);
    expect(orderedIndexedDecorations(layers, index, [...index.ids].reverse())).toEqual(layers);
  });

  it('reuses exact ID order through non-adjacent persistent snapshots, but not changed IDs or order', () => {
    const plain = Array.from({ length: 5000 }, (_, i) => makeDecorationLayer(String(i)));
    const first = updateDecorationArray(plain, new Map([[0, { ...plain[0], x: 1 }]]));
    const index = decorationSelectionIndex(first);
    const moved = updateDecorationArray(first, new Map([[32, { ...first[32], x: 2 }]]));
    const later = updateDecorationArray(moved, new Map([[4096, { ...moved[4096], visible: false }]]));
    expect(decorationSelectionIndex(later, index)).toBe(index);
    expect(decorationSelectionIndex(first, index)).toBe(index);
    const independent = updateDecorationArray(plain, new Map([[12, { ...plain[12], rotation: 3 }]]));
    expect(decorationSelectionIndex(independent, index)).toBe(index);
    const reordered = updateDecorationArray(
      later,
      new Map([
        [1, later[2]],
        [2, later[1]]
      ])
    );
    const next = decorationSelectionIndex(reordered, index);
    expect(next).not.toBe(index);
    expect(next.positions.get('1')).toBe(2);
    expect(next.positions.get('2')).toBe(1);
    expect(orderedIndexedDecorations(reordered, next, ['1', '2'])).toEqual([reordered[1], reordered[2]]);
    const replaced = updateDecorationArray(later, new Map([[4999, makeDecorationLayer('replacement')]]));
    expect(decorationSelectionIndex(replaced, index).positions.get('replacement')).toBe(4999);
    expect(decorationSelectionIndex([...later], index)).toBe(index);
    expect(decorationSelectionIndex(later.slice(1), index)).not.toBe(index);
  });

  it('reuses exact changed positions for plain projection arrays and checks changed IDs', () => {
    const plain = Array.from({ length: 1000 }, (_, i) => makeDecorationLayer(String(i)));
    const previous = decorationSelectionIndex(plain);
    const moved = plain.slice();
    moved[512] = { ...plain[512], x: 2 };
    rememberDecorationTransforms(plain, moved, [512]);
    expect(decorationSelectionIndex(moved, previous)).toBe(previous);
    const renamed = moved.slice();
    renamed[512] = { ...moved[512], id: 'new-id' };
    rememberDecorationTransforms(moved, renamed, [512]);
    const updated = decorationSelectionIndex(renamed, previous);
    expect(updated).not.toBe(previous);
    expect(updated.positions.has('512')).toBe(false);
    expect(updated.positions.get('new-id')).toBe(512);
    expect(decorationSelectionIndex(plain, updated)).not.toBe(updated);
  });

  it('preserves array references only when every value and its order match', () => {
    const previous = ['a', 'b'];
    expect(retainEqualArray(previous, ['a', 'b'])).toBe(previous);
    expect(retainEqualArray(previous, ['b', 'a'])).not.toBe(previous);
    expect(retainEqualArray(previous, ['a'])).not.toBe(previous);
  });
});

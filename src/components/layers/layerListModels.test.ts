import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID, HEAD_ROW_ID } from '../../constants/layers';
import { editDecorationArray } from '../../lib/editor/decorationEdits';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { DecorationGroup, DecorationLayer } from '../../types/role';
import {
  applyLayerSelection,
  buildLayerRowModels,
  collapsedAncestorGroupIdsForLayer,
  createLayerSelectionState,
  mergeReferenceImageRows,
  orderedSelectionTargetsForScroll,
  projectLayerRows
} from './layerListModels';
import { buildVirtualGeometry, type VirtualLayerRow } from './layerListVirtualization';
import {
  projectStableLayerListInput,
  sameDecorationId,
  sameDecorationListInput,
  sameDecorationRow,
  sameLayerListInput,
  sameReferenceImageRow
} from './useStableLayerListInput';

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

function group(id: string, members: NonNullable<DecorationGroup['members']>, patch: Partial<DecorationGroup> = {}): DecorationGroup {
  return {
    id,
    name: id,
    members,
    visible: true,
    ...patch
  };
}

function referenceImage(id: string): ReferenceImageLayer {
  return {
    id,
    name: `${id}.png`,
    src: `blob:${id}`,
    width: 10,
    height: 10,
    x: 0,
    y: 0,
    scale: 1,
    opacity: 1,
    visible: true
  };
}

describe('layer list row models', () => {
  it('places the head row among free decoration rows', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [],
      roleLayerOrder: ['a', HEAD_LAYER_ID, 'b']
    });

    expect(rows.map(row => row.rowId)).toEqual(['item:a', HEAD_ROW_ID, 'item:b']);
    expect(applyLayerSelection(rows[1], createLayerSelectionState([HEAD_LAYER_ID]))).toMatchObject({
      type: 'head',
      selected: true,
      grouped: false
    });
  });

  it('keeps stable duplicate instances and normalizes incomplete or stale order', () => {
    const first = layer('a');
    const second = { ...layer('a'), visible: false };
    const unmatched = layer('b');
    const decorations = [first, unmatched, second];
    const roleLayerOrder = ['missing', 'a', HEAD_LAYER_ID, 'a', HEAD_LAYER_ID, 'a'];
    const rows = buildLayerRowModels({ decorations, groups: [], roleLayerOrder });

    expect(rows.map(row => [row.type, row.rowId, row.type === 'item' || row.type === 'head' ? row.index : undefined])).toEqual([
      ['item', 'item:a', 0],
      ['head', HEAD_ROW_ID, 1],
      ['item', 'item:a', 2],
      ['item', 'item:b', 3]
    ]);
    expect(rows[0].type === 'item' ? rows[0].deco : undefined).toBe(first);
    expect(rows[2].type === 'item' ? rows[2].deco : undefined).toBe(second);
    expect(rows[3].type === 'item' ? rows[3].deco : undefined).toBe(unmatched);
  });

  it('renders nested groups and grouped head members in layer order', () => {
    const child = group('child', [
      { type: 'layer', id: HEAD_LAYER_ID },
      { type: 'layer', id: 'b' }
    ]);
    const parent = group('parent', [
      { type: 'layer', id: 'a' },
      { type: 'group', id: 'child' }
    ]);

    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [child, parent],
      roleLayerOrder: ['a', HEAD_LAYER_ID, 'b']
    });

    expect(rows.map(row => `${row.type}:${'group' in row && row.group ? row.group.id : row.rowId}:${row.depth}`)).toEqual([
      'group:parent:0',
      'item:parent:1',
      'group:child:1',
      'head:child:2',
      'item:child:2'
    ]);
    const selection = createLayerSelectionState(['a', HEAD_LAYER_ID, 'b']);
    expect(applyLayerSelection(rows[0], selection).selected).toBe(true);
    expect(applyLayerSelection(rows[2], selection).selected).toBe(true);
    expect(rows[0].type === 'group' ? rows[0].descendantIds : undefined).toEqual(['a', HEAD_LAYER_ID, 'b']);
  });

  it('hides collapsed group children while preserving layer indices for subsequent rows', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [
        group('g1', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ],
      roleLayerOrder: ['a', 'b', HEAD_LAYER_ID],
      collapsedGroupIds: new Set(['g1'])
    });

    expect(rows.map(row => row.type)).toEqual(['group', 'head']);
    expect(rows[1].type === 'head' ? rows[1].index : -1).toBe(2);
  });

  it('keeps layer indices identical whether nested groups are expanded or collapsed', () => {
    const groups = [
      group('outer', [{ type: 'group', id: 'inner' }]),
      group('inner', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ]),
      group('second', [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: 'd' }
      ])
    ];
    const input = {
      decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
      groups,
      roleLayerOrder: ['a', 'b', 'c', 'd', HEAD_LAYER_ID]
    };

    const expanded = buildLayerRowModels(input);
    const collapsedOuter = buildLayerRowModels({ ...input, collapsedGroupIds: new Set(['outer', 'second']) });
    const collapsedInner = buildLayerRowModels({ ...input, collapsedGroupIds: new Set(['inner', 'second']) });

    const headIndex = (rows: ReturnType<typeof buildLayerRowModels>) => rows.find(row => row.type === 'head')?.index;
    expect(headIndex(expanded)).toBe(4);
    expect(headIndex(collapsedOuter)).toBe(4);
    expect(headIndex(collapsedInner)).toBe(4);
  });

  it('applies empty, single, multiple, and very large selection semantics after structure building', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [
        group('g1', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ],
      roleLayerOrder: ['a', 'b', HEAD_LAYER_ID]
    });

    const groupRow = rows.find(row => row.type === 'group')!;
    const itemRows = rows.filter(row => row.type === 'item');
    const headRow = rows.find(row => row.type === 'head')!;

    expect(rows.map(row => applyLayerSelection(row, createLayerSelectionState([])).selected)).toEqual(rows.map(() => false));
    expect(applyLayerSelection(itemRows[0], createLayerSelectionState(['a'])).selected).toBe(true);
    expect(applyLayerSelection(groupRow, createLayerSelectionState(['a'])).selected).toBe(false);
    expect(applyLayerSelection(groupRow, createLayerSelectionState(['a', 'b'])).selected).toBe(true);

    const largeSelection = createLayerSelectionState(['a', ...Array.from({ length: 500 }, (_, index) => `id-${index}`)]);
    expect(applyLayerSelection(groupRow, largeSelection).selected).toBe(false);
    expect(applyLayerSelection(itemRows[0], largeSelection).selected).toBe(true);
    expect(applyLayerSelection(itemRows[1], largeSelection).selected).toBe(false);
    expect(applyLayerSelection(headRow, largeSelection).selected).toBe(false);

    const allLayers = createLayerSelectionState(['a', 'b', HEAD_LAYER_ID, ...Array.from({ length: 498 }, (_, index) => `extra-${index}`)]);
    expect(applyLayerSelection(groupRow, allLayers).selected).toBe(true);
    expect(itemRows.every(row => applyLayerSelection(row, allLayers).selected)).toBe(true);
    expect(applyLayerSelection(headRow, allLayers).selected).toBe(true);
  });

  it('keeps structural rows and virtual geometry independent from selection updates', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [],
      roleLayerOrder: ['a', HEAD_LAYER_ID, 'b']
    });
    const virtualRows: VirtualLayerRow[] = [...rows, { key: 'spacer', rowId: 'spacer', type: 'spacer', selected: false }];
    const geometry = buildVirtualGeometry(virtualRows);
    const selectedRows = rows.map(row => applyLayerSelection(row, createLayerSelectionState(['a', HEAD_LAYER_ID])));

    expect(rows.map(row => row.selected)).toEqual([false, false, false]);
    expect(selectedRows.map(row => row.selected)).toEqual([true, true, false]);
    expect(buildVirtualGeometry(virtualRows)).toEqual(geometry);
  });

  it('keeps list inputs stable for transform edits but not row changes or reorder', () => {
    const a = layer('a');
    const b = layer('b');
    const input = [a, b];

    expect(sameLayerListInput(input, [{ ...a, x: 3, y: 4, rotation: 15, scaleX: 2, opacity: 0.5 }, b], sameDecorationRow)).toBe(true);
    expect(sameLayerListInput(input, [{ ...a, assetId: 'new' }, b], sameDecorationRow)).toBe(false);
    expect(sameLayerListInput(input, [{ ...a, visible: false }, b], sameDecorationRow)).toBe(false);
    expect(sameLayerListInput(input, [b, a], sameDecorationRow)).toBe(false);
    expect(sameLayerListInput(input, [a], sameDecorationRow)).toBe(false);
  });

  it('refreshes image rows for a changed name, thumbnail or visibility but not a transform', () => {
    const image = referenceImage('ref');
    expect(sameReferenceImageRow(image, { ...image, x: 7, y: 8, scale: 3, opacity: 0.5 })).toBe(true);
    expect(sameReferenceImageRow(image, { ...image, name: 'new.png' })).toBe(false);
    expect(sameReferenceImageRow(image, { ...image, src: 'blob:new' })).toBe(false);
    expect(sameReferenceImageRow(image, { ...image, visible: false })).toBe(false);
  });

  it('keeps adjacent reference images in order around a collapsed group and at stack edges', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b'), layer('c')],
      groups: [group('g', [{ type: 'layer', id: 'b' }])],
      roleLayerOrder: ['a', 'b', 'c', HEAD_LAYER_ID],
      collapsedGroupIds: new Set(['g'])
    });
    const images = ['top', 'one', 'two', 'bottom'].map(referenceImage);
    const merged = mergeReferenceImageRows(rows, images, [
      'reference-image:bottom',
      HEAD_LAYER_ID,
      'c',
      'reference-image:two',
      'b',
      'reference-image:one',
      'a',
      'reference-image:top'
    ]);
    expect(merged.map(row => row.rowId)).toEqual([
      'reference-image:top',
      'item:a',
      'reference-image:one',
      'group:g',
      'reference-image:two',
      'item:c',
      HEAD_ROW_ID,
      'reference-image:bottom'
    ]);

    expect(mergeReferenceImageRows(rows, images.slice(1, 3), []).map(row => row.rowId)).toEqual([
      'reference-image:two',
      'reference-image:one',
      'item:a',
      'group:g',
      'item:c',
      HEAD_ROW_ID
    ]);
  });

  it('preserves reference image order across expanded and collapsed nested group boundaries', () => {
    const input = {
      decorations: [layer('a'), layer('b'), layer('c'), layer('d')],
      groups: [
        group('outer', [{ type: 'group', id: 'inner' }]),
        group('inner', [
          { type: 'layer', id: 'b' },
          { type: 'layer', id: 'c' }
        ])
      ],
      roleLayerOrder: ['a', 'b', 'c', 'd', HEAD_LAYER_ID]
    };
    const images = ['above', 'inside', 'below'].map(referenceImage);
    const canonical = [HEAD_LAYER_ID, 'd', 'reference-image:below', 'c', 'reference-image:inside', 'b', 'reference-image:above', 'a'];
    const expected = ['item:a', 'reference-image:above', 'reference-image:inside', 'group:outer', 'reference-image:below', 'item:d', HEAD_ROW_ID];
    for (const collapsedGroupIds of [new Set<string>(), new Set(['inner']), new Set(['outer']), new Set(['outer', 'inner'])]) {
      const rows = buildLayerRowModels({ ...input, collapsedGroupIds });
      expect(
        mergeReferenceImageRows(rows, images, canonical)
          .filter(row => !row.grouped)
          .map(row => row.rowId)
      ).toEqual(expected);
    }
  });

  it('places reference images between role rows using canonical bottom-to-top order', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [],
      roleLayerOrder: ['a', HEAD_LAYER_ID, 'b']
    });
    const merged = mergeReferenceImageRows(rows, [referenceImage('ref')], ['b', HEAD_LAYER_ID, 'reference-image:ref', 'a']);
    expect(merged.map(row => row.rowId)).toEqual(['item:a', 'reference-image:ref', HEAD_ROW_ID, 'item:b']);
  });

  it('keeps images outside group blocks when an order token falls in a group', () => {
    const rows = buildLayerRowModels({
      decorations: [layer('a'), layer('b')],
      groups: [
        group('g', [
          { type: 'layer', id: 'a' },
          { type: 'layer', id: 'b' }
        ])
      ],
      roleLayerOrder: ['a', 'b', HEAD_LAYER_ID]
    });
    const merged = mergeReferenceImageRows(rows, [referenceImage('ref')], ['b', 'reference-image:ref', 'a', HEAD_LAYER_ID]);
    expect(merged.map(row => row.rowId)).toEqual(['reference-image:ref', 'group:g', 'item:a', 'item:b', HEAD_ROW_ID]);
  });

  it('orders multi-selected targets across 5,500 decorations and finds collapsed ancestor groups', () => {
    const decorations = Array.from({ length: 5500 }, (_, i) => layer(`d-${i + 1}`));
    const g1 = group('g1', [
      { type: 'layer', id: 'd-2' },
      { type: 'layer', id: 'd-3' }
    ]);
    const g2Inner = group('g2-inner', [{ type: 'layer', id: 'd-5400' }]);
    const g2Outer = group('g2-outer', [{ type: 'group', id: 'g2-inner' }]);
    const collapsedGroupIds = new Set(['g2-inner', 'g2-outer']);

    const targets = orderedSelectionTargetsForScroll({
      decorations,
      roleLayerOrder: [decorations[0].id, HEAD_LAYER_ID, ...decorations.slice(1).map(item => item.id)],
      selectedIds: ['d-5400', HEAD_LAYER_ID, 'd-2'],
      selectedReferenceImageId: null
    });

    expect(targets).toEqual([
      { targetId: HEAD_LAYER_ID, rowId: HEAD_ROW_ID },
      { targetId: 'd-2', rowId: 'item:d-2' },
      { targetId: 'd-5400', rowId: 'item:d-5400' }
    ]);

    expect(collapsedAncestorGroupIdsForLayer([g1, g2Inner, g2Outer], 'd-2', collapsedGroupIds)).toEqual([]);
    expect(collapsedAncestorGroupIdsForLayer([g1, g2Inner, g2Outer], 'd-5400', collapsedGroupIds)).toEqual(['g2-inner', 'g2-outer']);
  });
});

it('keeps nested member order when two subgroups have the same first-layer rank', () => {
  const rows = buildLayerRowModels({
    decorations: [layer('a'), layer('b')],
    groups: [
      group('root', [
        { type: 'group', id: 'right' },
        { type: 'group', id: 'left' }
      ]),
      group('left', [{ type: 'layer', id: 'a' }]),
      group('right', [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: 'b' }
      ])
    ],
    roleLayerOrder: ['a', 'b', HEAD_LAYER_ID]
  });
  expect(rows.filter(row => row.type === 'group').map(row => row.group?.id)).toEqual(['root', 'right', 'left']);
});

describe('sparse layer row updates', () => {
  function fixture() {
    const decorations = Array.from({ length: 300 }, (_, i) => layer('s' + i));
    return {
      decorations,
      groups: [
        group('outer', [{ type: 'group', id: 'inner' }]),
        group('inner', [
          { type: 'layer', id: 's0' },
          { type: 'layer', id: 's1' }
        ])
      ],
      roleLayerOrder: [...decorations.map(deco => deco.id), HEAD_LAYER_ID],
      collapsedGroupIds: new Set<string>()
    };
  }

  it('updates visibility and the thumbnail without rebuilding other rows', () => {
    const input = fixture();
    const before = projectLayerRows(input);
    const decorations = [...input.decorations];
    decorations[0] = { ...decorations[0], visible: false };
    decorations[1] = { ...decorations[1], assetId: 'new-thumbnail' };
    const next = { ...input, decorations };
    const after = projectLayerRows(next, before);
    expect(after.rows).toEqual(buildLayerRowModels(next));
    expect(after.rows.filter((row, i) => row !== before.rows[i]).map(row => (row.type === 'item' ? row.deco.id : undefined))).toEqual(['s0', 's1']);
    const firstRow = before.rows.find(row => row.type === 'item' && row.deco.id === 's0');
    expect(firstRow && firstRow.type === 'item' ? firstRow.deco.visible : undefined).toBe(true);
  });

  it('keeps collapsed rows stable and rebuilds when the group opens or its order changes', () => {
    const input = { ...fixture(), collapsedGroupIds: new Set(['outer']) };
    const before = projectLayerRows(input);
    const decorations = [...input.decorations];
    decorations[0] = { ...decorations[0], visible: false };
    const next = { ...input, decorations };
    const after = projectLayerRows(next, before);
    expect(after.rows).toBe(before.rows);
    const opened = { ...next, collapsedGroupIds: new Set<string>() };
    const reordered = { ...opened, roleLayerOrder: [...opened.roleLayerOrder].reverse() };
    expect(projectLayerRows(opened, after).rows).toEqual(buildLayerRowModels(opened));
    expect(projectLayerRows(reordered, after).rows).toEqual(buildLayerRowModels(reordered));
  });

  it('falls back when a changed ID is duplicated or a bulk update exceeds the sparse path', () => {
    const input = fixture();
    input.decorations[1] = layer('s0');
    const before = projectLayerRows(input);
    const next = {
      ...input,
      decorations: input.decorations.map((deco, i) => (i === 1 ? { ...deco, visible: false } : deco))
    };
    const bulk = { ...input, decorations: input.decorations.map(deco => ({ ...deco, visible: false })) };
    expect(projectLayerRows(next, before).rows).toEqual(buildLayerRowModels(next));
    expect(projectLayerRows(bulk, before).rows).toEqual(buildLayerRowModels(bulk));
  });
});

describe('collapsed ancestor lookup keeps exact parent order across the lazy index threshold', () => {
  it.each([
    { depth: 4, unrelated: 80 },
    { depth: 5, unrelated: 57 },
    { depth: 5, unrelated: 58 },
    { depth: 90, unrelated: 1250 }
  ])('matches shallow/deep ancestor order ($depth, $unrelated)', ({ depth, unrelated }) => {
    const groups = Array.from({ length: unrelated }, (_, i) => group(`other-${i}`, [{ type: 'layer', id: `x${i}` }]));
    for (let i = 0; i < depth; i++) {
      groups.push(
        group(`ancestor-${i}`, [i === 0 ? { type: 'layer', id: 'target' } : { type: 'group', id: `ancestor-${i - 1}` }, { type: 'layer', id: `extra-${i}` }])
      );
    }
    // Add a duplicate claim after the first valid parent.
    groups.push(group('competing', [{ type: 'group', id: 'ancestor-2' }]));
    const collapsed = new Set(Array.from({ length: depth }, (_, i) => `ancestor-${i}`).filter((_, i) => i % 2 === 0));
    expect(collapsedAncestorGroupIdsForLayer(groups, 'target', collapsed)).toEqual([...collapsed]);
    expect(collapsedAncestorGroupIdsForLayer(groups, 'missing', collapsed)).toEqual([]);
    // Cycle in the deep part must not repeat ancestry or select a competing parent.
    groups[unrelated].members.push({ type: 'group', id: `ancestor-${depth - 1}` });
    expect(collapsedAncestorGroupIdsForLayer(groups, 'target', collapsed)).toEqual([...collapsed]);
  });

  it('stays empty without reading group members when nothing is collapsed', () => {
    const expensive = group('g', []);
    Object.defineProperty(expensive, 'members', {
      get() {
        throw new Error('Unexpected parent traversal');
      }
    });
    expect(collapsedAncestorGroupIdsForLayer([expensive], 'target', new Set())).toEqual([]);
  });
});

it('flattens expanded and collapsed 10,000-level group rows iteratively in the original order', () => {
  const depth = 10_000;
  const id = (i: number) => `deep-${i}`;
  const groups = Array.from({ length: depth }, (_, i) =>
    group(
      id(i),
      i + 1 < depth
        ? [{ type: 'group', id: id(i + 1) }]
        : [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'b' }
          ]
    )
  );
  const input = { decorations: [layer('a'), layer('b')], groups, roleLayerOrder: ['a', HEAD_LAYER_ID, 'b'] };
  const rows = buildLayerRowModels(input);
  expect(rows).toHaveLength(depth + 3);
  expect(rows[0]).toMatchObject({ type: 'group', depth: 0, itemCount: 2 });
  expect(rows[depth - 1]).toMatchObject({ type: 'group', depth: depth - 1 });
  expect(rows[depth]).toMatchObject({ type: 'item', depth, deco: { id: 'a' } });
  expect(rows[depth + 1]).toMatchObject({ type: 'item', depth, deco: { id: 'b' } });
  const collapsed = buildLayerRowModels({ ...input, collapsedGroupIds: new Set([id(0)]) });
  expect(collapsed).toHaveLength(2);
  expect(collapsed[0]).toMatchObject({ type: 'group', collapsed: true, itemCount: 2 });
});

it('uses consecutive point-edit changes while retaining the stable row and order snapshots', () => {
  const initial = Array.from({ length: 300 }, (_, i) => layer('stable-' + i));
  let rows = projectStableLayerListInput(initial, sameDecorationRow, undefined, sameDecorationListInput);
  let order = projectStableLayerListInput(initial, sameDecorationId, undefined, sameDecorationListInput);
  let current = initial;
  for (let i = 0; i < 30; i++) {
    current = editDecorationArray(current, ['stable-' + i], deco => ({ ...deco, x: i + 1 }));
    rows = projectStableLayerListInput(current, sameDecorationRow, rows, sameDecorationListInput);
    order = projectStableLayerListInput(current, sameDecorationId, order, sameDecorationListInput);
    expect(rows.stable).toBe(initial);
    expect(order.stable).toBe(initial);
    expect(rows.source).toBe(current);
  }
  const visible = editDecorationArray(current, ['stable-10'], deco => ({ ...deco, visible: false, assetId: 'new' }));
  rows = projectStableLayerListInput(visible, sameDecorationRow, rows, sameDecorationListInput);
  order = projectStableLayerListInput(visible, sameDecorationId, order, sameDecorationListInput);
  expect(rows.stable).toBe(visible);
  expect(order.stable).toBe(initial);
  const reversed = [...visible].reverse();
  rows = projectStableLayerListInput(reversed, sameDecorationRow, rows, sameDecorationListInput);
  order = projectStableLayerListInput(reversed, sameDecorationId, order, sameDecorationListInput);
  expect(rows.stable).toBe(reversed);
  expect(order.stable).toBe(reversed);
  const changedId = editDecorationArray(reversed, ['stable-10'], deco => ({ ...deco, id: 'replacement' }));
  order = projectStableLayerListInput(changedId, sameDecorationId, order, sameDecorationListInput);
  expect(order.stable).toBe(changedId);
  expect(projectStableLayerListInput(initial, sameDecorationId, order, sameDecorationListInput).stable).toBe(initial);
});

it('keeps the same stable rows after skipped persistent edits and catches skipped visibility or ID changes', () => {
  const base = Array.from({ length: 1500 }, (_, index) => layer('gap-' + index));
  const first = editDecorationArray(base, ['gap-0'], deco => ({ ...deco, x: 10 }));
  const skipped = editDecorationArray(first, ['gap-1024'], deco => ({ ...deco, x: 10 }));
  const next = editDecorationArray(skipped, ['gap-1499'], deco => ({ ...deco, x: 20 }));
  const initial = projectStableLayerListInput(first, sameDecorationRow, undefined, sameDecorationListInput);
  const retained = projectStableLayerListInput(next, sameDecorationRow, initial, sameDecorationListInput);
  expect(retained.stable).toBe(first);
  const hidden = editDecorationArray(next, ['gap-1024'], deco => ({ ...deco, visible: false }));
  const changed = editDecorationArray(hidden, ['gap-800'], deco => ({ ...deco, x: 10 }));
  expect(projectStableLayerListInput(changed, sameDecorationRow, retained, sameDecorationListInput).stable).toBe(changed);
  const replaced = editDecorationArray(changed, ['gap-1499'], deco => ({ ...deco, id: 'replacement' }));
  const final = editDecorationArray(replaced, ['gap-0'], deco => ({ ...deco, x: 30 }));
  const ids = projectStableLayerListInput(changed, sameDecorationId, undefined, sameDecorationListInput);
  expect(projectStableLayerListInput(final, sameDecorationId, ids, sameDecorationListInput).stable).toBe(final);
});

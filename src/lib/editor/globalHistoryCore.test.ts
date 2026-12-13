import { describe, expect, it } from 'vitest';
import { EDITOR_HISTORY_LIMIT } from '../../constants/editor';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { EMPTY_BLACK_AREA_FILL_DRAFT, type BlackAreaFillDraft } from '../../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT, type PinOutlineDraft } from '../../types/pinOutline';
import type { ReferenceImageHistorySnapshot } from './referenceImageModel';
import { HISTORY_LIMIT, type GlobalHistoryEntry } from './editorHistoryTypes';
import {
  clearGlobalHistory,
  clearGlobalRedo,
  collectLiveRoleCrdtTxIds,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo
} from './globalHistoryCore';
import { makeRoleHistoryEntry } from './editorRoleHistoryPatch';

function refSnapshot(urls: string[]): ReferenceImageHistorySnapshot {
  return {
    images: urls.map((src, index) => ({
      id: `img-${index}`,
      name: `img-${index}.png`,
      src,
      width: 10,
      height: 10,
      x: 0,
      y: 0,
      scale: 1,
      opacity: 1,
      visible: true
    })),
    selectedId: urls.length ? 'img-0' : null,
    layerOrder: urls.map((_, index) => `reference-image:img-${index}`)
  };
}

function pinDraft(count: number): PinOutlineDraft {
  return {
    pins: Array.from({ length: count }, (_, index) => ({ id: `pin-${index}`, x: index * 10, y: index * 5 })),
    edgesByPinId: {},
    selectedPinId: count ? `pin-${count - 1}` : null,
    selectedEdgePinId: null
  };
}

function blackFillDraft(targetCount: number): BlackAreaFillDraft {
  return {
    ...EMPTY_BLACK_AREA_FILL_DRAFT,
    target: pinDraft(targetCount)
  };
}

describe('globalHistoryCore', () => {
  it('defaults to the unified 1000-step editor history limit', () => {
    expect(EDITOR_HISTORY_LIMIT).toBe(1000);
    expect(HISTORY_LIMIT).toBe(1000);
  });

  it('undoes and redoes entries across all four domains in strict chronological order', () => {
    let state = createGlobalHistoryState();
    const roleEntry: GlobalHistoryEntry = {
      domain: 'role',
      entry: makeRoleHistoryEntry(
        makeRoleDocument({ name: 'before' }),
        makeRoleDocument({ name: 'after' })
      )!
    };
    const imageEntry: GlobalHistoryEntry = {
      domain: 'reference-image',
      before: refSnapshot([]),
      after: refSnapshot(['blob:one'])
    };
    const pinEntry: GlobalHistoryEntry = {
      domain: 'pin-outline',
      before: EMPTY_PIN_OUTLINE_DRAFT,
      after: pinDraft(2)
    };
    const fillEntry: GlobalHistoryEntry = {
      domain: 'black-area-fill',
      before: EMPTY_BLACK_AREA_FILL_DRAFT,
      after: blackFillDraft(3)
    };

    state = pushGlobalHistoryEntry(state, roleEntry);
    state = pushGlobalHistoryEntry(state, imageEntry);
    state = pushGlobalHistoryEntry(state, pinEntry);
    state = pushGlobalHistoryEntry(state, fillEntry);
    expect(state.past).toHaveLength(4);
    expect(state.future).toHaveLength(0);

    const undoneDomains: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const result = popGlobalUndo(state, (entry) => {
        undoneDomains.push(entry.domain);
        return entry;
      });
      expect(result.applied).toBe(true);
      state = result.state;
    }
    expect(undoneDomains).toEqual(['black-area-fill', 'pin-outline', 'reference-image', 'role']);
    expect(state.past).toHaveLength(0);
    expect(state.future).toHaveLength(4);

    const redoneDomains: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const result = shiftGlobalRedo(state, (entry) => {
        redoneDomains.push(entry.domain);
        return entry;
      });
      expect(result.applied).toBe(true);
      state = result.state;
    }
    expect(redoneDomains).toEqual(['role', 'reference-image', 'pin-outline', 'black-area-fill']);
    expect(state.past).toHaveLength(4);
    expect(state.future).toHaveLength(0);
  });

  it('trims oldest entries at the limit and increments prunedGeneration when discarding history', () => {
    let state = createGlobalHistoryState();
    for (let i = 0; i < 5; i += 1) {
      state = pushGlobalHistoryEntry(
        state,
        { domain: 'pin-outline', before: pinDraft(i), after: pinDraft(i + 1) },
        3
      );
    }

    expect(state.past).toHaveLength(3);
    expect(state.past[0].domain === 'pin-outline' && state.past[0].after.pins.length).toBe(3);
    expect(state.prunedGeneration).toBe(2);

    const undone = popGlobalUndo(state, (entry) => entry, 3);
    state = undone.state;
    const genBeforeDiscard = state.prunedGeneration;

    // A new push from any domain clears global future and increments prunedGeneration.
    state = pushGlobalHistoryEntry(
      state,
      {
        domain: 'role',
        entry: makeRoleHistoryEntry(
          makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 0, y: 0 })] }),
          makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 1, y: 2 })] }),
          ['a'],
          ['a']
        )!
      },
      3
    );
    expect(state.future).toHaveLength(0);
    expect(state.prunedGeneration).toBe(genBeforeDiscard + 1);
  });

  it('collects reachable reference image URLs across past and future and releases them once evicted or cleared', () => {
    let state = createGlobalHistoryState();
    state = pushGlobalHistoryEntry(
      state,
      { domain: 'reference-image', before: refSnapshot([]), after: refSnapshot(['blob:first']) },
      2
    );
    state = pushGlobalHistoryEntry(
      state,
      { domain: 'reference-image', before: refSnapshot(['blob:first']), after: refSnapshot(['blob:first', 'blob:second']) },
      2
    );
    expect([...collectReachableReferenceImageUrls(state)].sort()).toEqual(['blob:first', 'blob:second']);

    // Undo moves second entry to future; both URLs must remain reachable.
    state = popGlobalUndo(state, (entry) => entry, 2).state;
    expect([...collectReachableReferenceImageUrls(state)].sort()).toEqual(['blob:first', 'blob:second']);

    // Clearing redo drops blob:second from reachable set.
    const genBeforeClearRedo = state.prunedGeneration;
    state = clearGlobalRedo(state);
    expect(state.prunedGeneration).toBe(genBeforeClearRedo + 1);
    expect([...collectReachableReferenceImageUrls(state)]).toEqual(['blob:first']);

    // Clearing global history drops all URLs.
    const genBeforeClear = state.prunedGeneration;
    state = clearGlobalHistory(state);
    expect(state.prunedGeneration).toBe(genBeforeClear + 1);
    expect([...collectReachableReferenceImageUrls(state)]).toEqual([]);
  });

  it('does not mutate state when undo or redo is unavailable or resolver returns null', () => {
    const empty = createGlobalHistoryState();
    expect(popGlobalUndo(empty, (entry) => entry)).toEqual({ state: empty, applied: false, skipped: false });
    expect(shiftGlobalRedo(empty, (entry) => entry)).toEqual({ state: empty, applied: false, skipped: false });

    const withRole = pushGlobalHistoryEntry(empty, {
      domain: 'role',
      entry: makeRoleHistoryEntry(
        makeRoleDocument({ decorations: [makeDecorationLayer('a')] }),
        makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 5 })] })
      )!
    });
    expect(popGlobalUndo(withRole, () => null)).toEqual({ state: withRole, applied: false, skipped: false });
  });

  it('auto-skips stale entries without jamming and supports composite multi-domain entries', () => {
    let state = createGlobalHistoryState();
    state = pushGlobalHistoryEntry(state, {
      domain: 'composite',
      entries: [
        { domain: 'role-crdt', txId: 'tx-live' },
        { domain: 'reference-image', before: refSnapshot([]), after: refSnapshot(['blob:comp']) }
      ]
    });
    state = pushGlobalHistoryEntry(state, { domain: 'role-crdt', txId: 'tx-stale' });

    expect([...collectReachableReferenceImageUrls(state)]).toEqual(['blob:comp']);
    const live = collectLiveRoleCrdtTxIds(state);
    expect([...live.past].sort()).toEqual(['tx-live', 'tx-stale']);
    expect([...live.future]).toEqual([]);

    const undone = popGlobalUndo(state, (entry) => {
      if (entry.domain === 'role-crdt' && entry.txId === 'tx-stale') {
        return { status: 'skip' };
      }
      return { status: 'applied', inverse: entry };
    });
    expect(undone.applied).toBe(true);
    expect(undone.skipped).toBe(true);
    expect(undone.state.past).toHaveLength(0);
    expect(undone.state.future).toHaveLength(1);
    expect(undone.state.future[0].domain).toBe('composite');
  });
});

import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createRoleUndoManager } from '../../lib/collab/roleUndo';
import { applyRolePatchToYDoc, createRoleProjection, getRoleYRoots, LOCAL_YJS_ORIGIN, replaceYDocFromRole } from '../../lib/collab/roleYjsSchema';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from '../../lib/editor/editorHistoryCommands';
import type { GlobalHistoryEntry, GlobalHistoryLeafEntry } from '../../lib/editor/editorHistoryTypes';
import { applyBaseRoleAppearanceUpdate } from '../../lib/editor/editorRoleCommands';
import { createHistoryIdPool, makeRoleHistoryEntry } from '../../lib/editor/editorRoleHistoryPatch';
import { validSelectionIds } from '../../lib/editor/editorTransformUtils';
import {
  clearGlobalHistory,
  collectLiveRoleCrdtTxIds,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo
} from '../../lib/editor/globalHistoryCore';
import type { ReferenceImageHistorySnapshot } from '../../lib/editor/referenceImageModel';
import { createRoleTransactionDraft } from '../../lib/editor/roleTransactionDraft';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { type BlackAreaFillDraft, EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT, type PinOutlineDraft } from '../../types/pinOutline';
import type { RoleDocument } from '../../types/role';

function createUnifiedSessionHarness(initialRole: RoleDocument) {
  const idPool = createHistoryIdPool();
  let role = initialRole;
  let collapsedGroupIds = new Set<string>();
  let selection: string[] = [];
  let refImage: ReferenceImageHistorySnapshot = { images: [], selectedId: null, layerOrder: [] };
  let pinDraft: PinOutlineDraft = EMPTY_PIN_OUTLINE_DRAFT;
  let blackFillDraft: BlackAreaFillDraft = EMPTY_BLACK_AREA_FILL_DRAFT;
  let history = createGlobalHistoryState();

  const applySelection = (ids: string[] | undefined) => {
    if (ids === undefined) return;
    selection = [...ids];
  };

  return {
    get state() {
      return { role, collapsedGroupIds, selection, refImage, pinDraft, blackFillDraft, history };
    },
    setSelection(ids: string[]) {
      selection = [...ids];
    },
    changeCamp(camp: string) {
      const next = applyBaseRoleAppearanceUpdate(role, { type: 'camp', camp });
      const entry = makeRoleHistoryEntry(role, next, undefined, undefined, idPool);
      if (!entry) return;
      history = pushGlobalHistoryEntry(history, { domain: 'role', entry });
      role = next;
    },
    renameGroup(groupId: string, name: string) {
      const draft = createRoleTransactionDraft(role, idPool);
      if (!draft.patchGroupFields(groupId, { name })) return;
      const committed = draft.finalize();
      if (!committed) return;
      history = pushGlobalHistoryEntry(history, {
        domain: 'role',
        entry: { kind: 'patch', patch: committed.patch }
      });
      role = committed.after;
    },
    toggleGroupCollapsed(groupId: string) {
      if (!role.groups?.some(group => group.id === groupId)) return;
      const next = new Set(collapsedGroupIds);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      collapsedGroupIds = next;
    },
    dragLayer(id: string, dx: number, dy: number) {
      const draft = createRoleTransactionDraft(role, idPool);
      if (!draft.translateDecorations([id], dx, dy)) return;
      const committed = draft.finalize();
      if (!committed) return;
      history = pushGlobalHistoryEntry(history, {
        domain: 'role',
        entry: { kind: 'patch', patch: committed.patch, selectionIds: [id], inverseSelectionIds: [id] }
      });
      role = committed.after;
      selection = [id];
    },
    setRefImage(next: ReferenceImageHistorySnapshot) {
      history = pushGlobalHistoryEntry(history, {
        domain: 'reference-image',
        before: refImage,
        after: next
      });
      refImage = next;
    },
    setPinDraft(next: PinOutlineDraft) {
      history = pushGlobalHistoryEntry(history, {
        domain: 'pin-outline',
        before: pinDraft,
        after: next
      });
      pinDraft = next;
    },
    setBlackFillDraft(next: BlackAreaFillDraft) {
      history = pushGlobalHistoryEntry(history, {
        domain: 'black-area-fill',
        before: blackFillDraft,
        after: next
      });
      blackFillDraft = next;
    },
    undo() {
      const result = popGlobalUndo(history, (entry: GlobalHistoryEntry) => {
        if (entry.domain === 'role') {
          const step = resolveRoleHistoryUndo(role, entry.entry);
          role = step.nextRole;
          applySelection(step.restoreSelectionIds);
          return { domain: 'role', entry: step.inverseEntry };
        }
        if (entry.domain === 'reference-image') {
          refImage = entry.before;
          return entry;
        }
        if (entry.domain === 'pin-outline') {
          pinDraft = entry.before;
          return entry;
        }
        if (entry.domain === 'role-crdt') return entry;
        if (entry.domain === 'black-area-fill') {
          blackFillDraft = entry.before;
          return entry;
        }
        return entry;
      });
      history = result.state;
      return result.applied;
    },
    redo() {
      const result = shiftGlobalRedo(history, (entry: GlobalHistoryEntry) => {
        if (entry.domain === 'role') {
          const step = resolveRoleHistoryRedo(role, entry.entry);
          role = step.nextRole;
          applySelection(step.restoreSelectionIds);
          return { domain: 'role', entry: step.inverseEntry };
        }
        if (entry.domain === 'reference-image') {
          refImage = entry.after;
          return entry;
        }
        if (entry.domain === 'pin-outline') {
          pinDraft = entry.after;
          return entry;
        }
        if (entry.domain === 'role-crdt') return entry;
        if (entry.domain === 'black-area-fill') {
          blackFillDraft = entry.after;
          return entry;
        }
        return entry;
      });
      history = result.state;
      return result.applied;
    },
    clearAll() {
      history = clearGlobalHistory(history);
    }
  };
}

describe('unified single-layer editor session history integration', () => {
  it('preserves former base-history edits (camp/rename/collapse) after layer drags and restores in strict chronological order', () => {
    const initial = makeRoleDocument({
      camp: 'royal',
      decorations: [makeDecorationLayer('a', { x: 0, y: 0 }), makeDecorationLayer('b', { x: 10, y: 0 })],
      groups: [
        makeDecorationGroup('g1', {
          name: 'Initial',
          members: [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'b' }
          ]
        })
      ]
    });
    const session = createUnifiedSessionHarness(initial);

    // 1. Former Base edits followed by a former Local drag edit (previously wiped Base past!)
    session.setSelection(['b']);
    session.changeCamp('rebel');
    session.renameGroup('g1', 'Renamed');
    session.toggleGroupCollapsed('g1');
    session.dragLayer('a', 5, -3);

    expect(session.state.role.camp).toBe('rebel');
    expect(session.state.role.groups[0]).toMatchObject({ name: 'Renamed' });
    expect(session.state.collapsedGroupIds.has('g1')).toBe(true);
    expect(session.state.role.decorations[0]).toMatchObject({ x: 5, y: -3 });

    // Undo in strict reverse chronological order
    expect(session.undo()).toBe(true); // undo drag
    expect(session.state.role.decorations[0]).toMatchObject({ x: 0, y: 0 });
    expect(session.state.selection).toEqual(['a']);

    // Select 'b' before undoing non-selection edits: selection must stay ['b']!
    // Group collapse is UI-only and does not consume an undo step.
    session.setSelection(['b']);
    expect(session.undo()).toBe(true); // undo rename directly (skips silent collapse)
    expect(session.state.role.groups[0].name).toBe('Initial');
    expect(session.state.collapsedGroupIds.has('g1')).toBe(true);
    expect(session.state.selection).toEqual(['b']);

    expect(session.undo()).toBe(true); // undo camp
    expect(session.state.role.camp).toBe('royal');
    expect(session.state.selection).toEqual(['b']);
    expect(session.undo()).toBe(false);
  });

  it('undoes camp change BEFORE earlier drag when camp change happened last (fixes two-stack priority bug)', () => {
    const initial = makeRoleDocument({
      camp: 'royal',
      decorations: [makeDecorationLayer('a', { x: 0, y: 0 })]
    });
    const session = createUnifiedSessionHarness(initial);

    session.dragLayer('a', 12, 8);
    session.changeCamp('rebel');

    // First undo MUST revert camp, NOT the earlier drag
    expect(session.undo()).toBe(true);
    expect(session.state.role.camp).toBe('royal');
    expect(session.state.role.decorations[0]).toMatchObject({ x: 12, y: 8 });

    // Second undo reverts the drag
    expect(session.undo()).toBe(true);
    expect(session.state.role.decorations[0]).toMatchObject({ x: 0, y: 0 });

    // Redo replays drag then camp
    expect(session.redo()).toBe(true);
    expect(session.state.role.decorations[0]).toMatchObject({ x: 12, y: 8 });
    expect(session.state.role.camp).toBe('royal');

    expect(session.redo()).toBe(true);
    expect(session.state.role.camp).toBe('rebel');
  });

  it('interleaves role, reference image, pin outline, and black area fill on one timeline and invalidates redo globally', () => {
    const session = createUnifiedSessionHarness(makeRoleDocument({ camp: 'royal', decorations: [makeDecorationLayer('a')] }));

    const refSnap: ReferenceImageHistorySnapshot = {
      images: [
        {
          id: 'ref-1',
          name: 'ref.png',
          src: 'blob:ref-1',
          width: 20,
          height: 20,
          x: 0,
          y: 0,
          scale: 1,
          opacity: 1,
          visible: true
        }
      ],
      selectedId: 'ref-1',
      layerOrder: ['reference-image:ref-1']
    };
    const nextPin: PinOutlineDraft = {
      pins: [{ id: 'p1', x: 1, y: 2 }],
      edgesByPinId: {},
      selectedPinId: 'p1',
      selectedEdgePinId: null
    };
    const nextBlackFill: BlackAreaFillDraft = {
      ...EMPTY_BLACK_AREA_FILL_DRAFT,
      target: {
        pins: [{ id: 'b1', x: 3, y: 4 }],
        edgesByPinId: {},
        selectedPinId: 'b1',
        selectedEdgePinId: null
      }
    };

    session.dragLayer('a', 4, 6);
    session.setRefImage(refSnap);
    session.setPinDraft(nextPin);
    session.setBlackFillDraft(nextBlackFill);

    expect([...collectReachableReferenceImageUrls(session.state.history)]).toEqual(['blob:ref-1']);

    // Undo all 4 in strict reverse chronological order
    expect(session.undo()).toBe(true);
    expect(session.state.blackFillDraft.target.pins).toHaveLength(0);
    expect(session.state.pinDraft.pins).toHaveLength(1);

    expect(session.undo()).toBe(true);
    expect(session.state.pinDraft.pins).toHaveLength(0);
    expect(session.state.refImage.images).toHaveLength(1);

    expect(session.undo()).toBe(true);
    expect(session.state.refImage.images).toHaveLength(0);
    expect(session.state.role.decorations[0]).toMatchObject({ x: 4, y: 6 });

    // Reference image URL is still reachable in future until overwritten
    expect([...collectReachableReferenceImageUrls(session.state.history)]).toEqual(['blob:ref-1']);

    // New role edit clears global redo across all other domains and drops ref URL reachability
    session.changeCamp('rebel');
    expect(session.state.history.future).toHaveLength(0);
    expect(session.redo()).toBe(false);
    expect([...collectReachableReferenceImageUrls(session.state.history)]).toEqual([]);

    session.clearAll();
    expect(session.state.history.past).toHaveLength(0);
  });

  it('restores filtered collab selection on CRDT undo/redo, auto-skips stale tokens, syncs pruning, and handles composite entries', () => {
    const doc = new Y.Doc();
    const peerDoc = new Y.Doc();
    try {
      const initial = makeRoleDocument({
        decorations: [makeDecorationLayer('a', { x: 0, y: 0 }), makeDecorationLayer('b', { x: 10, y: 0 })]
      });
      replaceYDocFromRole(doc, initial, 'seed');
      Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(doc));
      const project = createRoleProjection(doc);
      const undoManager = createRoleUndoManager(doc);
      const syncSpy = vi.fn();

      let history = createGlobalHistoryState();
      let selection: string[] = ['a', 'b'];
      let pinDraft: PinOutlineDraft = EMPTY_PIN_OUTLINE_DRAFT;

      // Commit tagged CRDT edit #1 with selection ['a', 'b']
      const before1 = project();
      const draft1 = createRoleTransactionDraft(before1);
      draft1.translateDecorations(['a', 'b'], 5, 0);
      const committed1 = draft1.finalize()!;
      undoManager.beginTaggedTransaction('tx-1');
      applyRolePatchToYDoc(doc, committed1.before, committed1.after, committed1.patch, LOCAL_YJS_ORIGIN);
      undoManager.stopCapturing();
      undoManager.endTaggedTransaction();
      history = pushGlobalHistoryEntry(history, {
        domain: 'role-crdt',
        txId: 'tx-1',
        selectionIds: ['a', 'b'],
        inverseSelectionIds: ['a', 'b']
      });

      // Push a composite entry (pin-outline + stale role-crdt) and a standalone stale role-crdt
      const nextPin: PinOutlineDraft = {
        pins: [{ id: 'p1', x: 1, y: 2 }],
        edgesByPinId: {},
        selectedPinId: 'p1',
        selectedEdgePinId: null
      };
      const compositeEntries: GlobalHistoryLeafEntry[] = [
        { domain: 'pin-outline', before: pinDraft, after: nextPin },
        { domain: 'role-crdt', txId: 'tx-stale-inner' }
      ];
      pinDraft = nextPin;
      history = pushGlobalHistoryEntry(history, { domain: 'composite', entries: compositeEntries });
      history = pushGlobalHistoryEntry(history, { domain: 'role-crdt', txId: 'tx-stale-top' });

      // Remote peer deletes layer 'b'
      getRoleYRoots(peerDoc).decorations.delete('b');
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peerDoc));

      const resolveUndoLeaf = (entry: GlobalHistoryLeafEntry) => {
        if (entry.domain === 'role-crdt') {
          if (undoManager.undoByTxId(entry.txId) !== 'applied') return { status: 'skip' as const };
          if (entry.selectionIds !== undefined) {
            selection = validSelectionIds(project(), entry.selectionIds);
          }
          return {
            status: 'applied' as const,
            inverse: {
              ...entry,
              selectionIds: entry.inverseSelectionIds ?? entry.selectionIds,
              inverseSelectionIds: entry.selectionIds
            }
          };
        }
        if (entry.domain === 'pin-outline') {
          pinDraft = entry.before;
          return { status: 'applied' as const, inverse: entry };
        }
        return { status: 'skip' as const };
      };

      // Undo #1 skips 'tx-stale-top' and undoes the composite (skipping stale inner token, reverting pinDraft)
      const step1 = popGlobalUndo(history, entry => {
        if (entry.domain === 'composite') {
          const inverse: GlobalHistoryLeafEntry[] = [];
          for (let i = entry.entries.length - 1; i >= 0; i -= 1) {
            const res = resolveUndoLeaf(entry.entries[i]);
            if (res.status === 'applied') inverse.unshift(res.inverse);
          }
          return inverse.length
            ? {
                status: 'applied',
                inverse: inverse.length === 1 ? inverse[0] : { domain: 'composite', entries: inverse }
              }
            : { status: 'skip' };
        }
        return resolveUndoLeaf(entry);
      });
      expect(step1.applied).toBe(true);
      expect(step1.skipped).toBe(true);
      expect(pinDraft.pins).toHaveLength(0);
      history = step1.state;

      // Undo #2 applies tx-1 and restores selection filtered to surviving layer ['a'] (excluding deleted 'b')
      selection = [];
      const step2 = popGlobalUndo(history, entry => (entry.domain === 'composite' ? { status: 'skip' } : resolveUndoLeaf(entry)));
      expect(step2.applied).toBe(true);
      expect(project().decorations.find(d => d.id === 'a')?.x).toBe(0);
      expect(selection).toEqual(['a']);
      history = step2.state;

      // Reconcile synchronization removes evicted txIds from both Yjs undo/redo stacks
      const liveIds = collectLiveRoleCrdtTxIds(history);
      syncSpy('reconcile', liveIds);
      undoManager.reconcileStacks(liveIds.past, liveIds.future);
      expect(syncSpy).toHaveBeenCalledWith('reconcile', { past: new Set(), future: new Set(['tx-1']) });

      undoManager.destroy();
    } finally {
      doc.destroy();
      peerDoc.destroy();
    }
  });
});

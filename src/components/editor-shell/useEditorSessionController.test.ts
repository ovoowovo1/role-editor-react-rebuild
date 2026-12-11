import { describe, expect, it } from 'vitest';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { applyGroupMetadataUpdate } from '../../lib/editor/editorGroupMutations';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from '../../lib/editor/editorHistoryCommands';
import type { GlobalHistoryEntry } from '../../lib/editor/editorHistoryTypes';
import { applyBaseRoleAppearanceUpdate } from '../../lib/editor/editorRoleCommands';
import { createHistoryIdPool, makeRoleHistoryEntry } from '../../lib/editor/editorRoleHistoryPatch';
import { applyTranslateDelta } from '../../lib/editor/editorTransformUtils';
import {
  clearGlobalHistory,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo
} from '../../lib/editor/globalHistoryCore';
import type { ReferenceImageHistorySnapshot } from '../../lib/editor/referenceImageModel';
import { EMPTY_BLACK_AREA_FILL_DRAFT, type BlackAreaFillDraft } from '../../types/blackAreaFill';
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
      const next = applyGroupMetadataUpdate(role, { type: 'rename', groupId, name });
      const entry = makeRoleHistoryEntry(role, next, undefined, undefined, idPool);
      if (!entry) return;
      history = pushGlobalHistoryEntry(history, { domain: 'role', entry });
      role = next;
    },
    toggleGroupCollapsed(groupId: string) {
      if (!role.groups?.some((group) => group.id === groupId)) return;
      const next = new Set(collapsedGroupIds);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      collapsedGroupIds = next;
    },
    dragLayer(id: string, dx: number, dy: number) {
      const next = applyTranslateDelta(role, [id], dx, dy);
      if (next === role) return;
      history = pushGlobalHistoryEntry(history, {
        domain: 'role',
        entry: { kind: 'translate', ids: [id], dx, dy, selectionIds: [id] }
      });
      role = next;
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
      groups: [makeDecorationGroup('g1', { name: 'Initial', members: [{ type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }] })]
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
    const session = createUnifiedSessionHarness(
      makeRoleDocument({ camp: 'royal', decorations: [makeDecorationLayer('a')] })
    );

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
});

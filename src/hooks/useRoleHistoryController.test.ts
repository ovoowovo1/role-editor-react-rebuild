import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import {
  clearGlobalHistory,
  clearGlobalRedo,
  collectLiveRoleCrdtTxIds,
  collectReachableReferenceImageUrls,
  createGlobalHistoryState,
  popGlobalUndo,
  pushGlobalHistoryEntry,
  shiftGlobalRedo
} from '../lib/editor/globalHistoryCore';
import type { RoleCollabBridge } from '../types/collab';
import type { RoleDocument } from '../types/role';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../test/roleFixtures';
import type { GlobalHistoryController } from './useGlobalHistory';
import { useRoleHistoryController } from './useRoleHistoryController';

function createTestGlobalHistory() {
  let state = createGlobalHistoryState();
  const controller: GlobalHistoryController = {
    get canUndo() {
      return state.past.length > 0;
    },
    get canRedo() {
      return state.future.length > 0;
    },
    get prunedGeneration() {
      return state.prunedGeneration;
    },
    push(entry) {
      state = pushGlobalHistoryEntry(state, entry);
    },
    beginTransaction() {},
    commitTransaction() {},
    abortTransaction() {},
    undo(resolveInverse) {
      const step = popGlobalUndo(state, resolveInverse);
      state = step.state;
      return step.applied;
    },
    redo(resolveInverse) {
      const step = shiftGlobalRedo(state, resolveInverse);
      state = step.state;
      return step.applied;
    },
    clear() {
      state = clearGlobalHistory(state);
    },
    clearRedo() {
      state = clearGlobalRedo(state);
    },
    collectReachableReferenceImageUrls() {
      return collectReachableReferenceImageUrls(state);
    },
    collectLiveRoleCrdtTxIds() {
      return collectLiveRoleCrdtTxIds(state);
    },
    subscribeSync() {
      return () => {};
    }
  };
  return {
    controller,
    getState: () => state
  };
}

function createDisconnectedCollabBridge(): RoleCollabBridge {
  return {
    isActive: () => false,
    commitPatch: () => false,
    commitDiff: () => false,
    previewTransform: () => undefined,
    finishTransformPreview: () => undefined,
    committedTransformRole: () => undefined,
    committedRole: () => undefined,
    replaceDocument: () => {},
    undo: () => 'empty',
    redo: () => 'empty',
    syncHistoryState: () => {}
  };
}

describe('useRoleHistoryController Pass 5 regressions', () => {
  it('reports rejected visibility commits without publishing the group change', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('a')],
      groups: [makeDecorationGroup('group', { members: [{ type: 'layer', id: 'a' }] })]
    });
    const { controller: globalHistory, getState } = createTestGlobalHistory();
    const setRoleDirect = vi.fn();
    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge: { ...createDisconnectedCollabBridge(), isActive: () => true },
        roleRef: { current: initial },
        setRoleDirect,
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: [],
        selectedIdsRef: { current: [] },
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef: { current: null },
        restoreSelection: vi.fn()
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    expect(api.updateGroupRole({ type: 'set-visibility', groupId: 'group', visible: false })).toBe(false);
    expect(setRoleDirect).not.toHaveBeenCalled();
    expect(getState().past).toHaveLength(0);
  });

  it('records single-player transform slider undo history when a disconnected collabBridge wrapper is passed', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0, rotation: 0 })]
    });
    const roleRef = { current: initial };
    const selectedIdsRef = { current: ['deco-1'] };
    const activeRoleTxRef: { current: ActiveRoleTransaction | null } = { current: null };
    const { controller: globalHistory, getState } = createTestGlobalHistory();
    const restoreSelection = vi.fn();

    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge: createDisconnectedCollabBridge(),
        roleRef,
        setRoleDirect(nextRole: RoleDocument) {
          roleRef.current = nextRole;
        },
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef,
        restoreSelection
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));

    api.beginTransient(true);
    api.applySilentTransformUpdate((current) => ({
      ...current,
      decorations: current.decorations.map((deco) =>
        deco.id === 'deco-1' ? { ...deco, rotation: 45 } : deco
      )
    }));
    api.commitTransient();

    expect(roleRef.current.decorations[0].rotation).toBe(45);
    expect(getState().past).toHaveLength(1);
    expect(activeRoleTxRef.current).toBeNull();

    api.undo();
    expect(roleRef.current.decorations[0].rotation).toBe(0);

    api.redo();
    expect(roleRef.current.decorations[0].rotation).toBe(45);
  });

  it('flushes an active transient transaction before discrete deletion so deleted layers are never resurrected', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0 }), makeDecorationLayer('deco-2', { x: 10 })]
    });
    const roleRef = { current: initial };
    const selectedIdsRef = { current: ['deco-1'] };
    const activeRoleTxRef: { current: ActiveRoleTransaction | null } = { current: null };
    const { controller: globalHistory, getState } = createTestGlobalHistory();

    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge: createDisconnectedCollabBridge(),
        roleRef,
        setRoleDirect(nextRole: RoleDocument) {
          roleRef.current = nextRole;
        },
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef,
        restoreSelection: vi.fn()
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));

    api.beginTransient(true);
    api.applySilentTransformUpdate((current) => ({
      ...current,
      decorations: current.decorations.map((deco) =>
        deco.id === 'deco-1' ? { ...deco, x: 30 } : deco
      )
    }));
    // Simulate pressing Delete while the slider still holds an active transient session
    api.commitSelectedDeletion(['deco-1']);

    expect(activeRoleTxRef.current).toBeNull();
    expect(roleRef.current.decorations.map((d) => d.id)).toEqual(['deco-2']);
    expect(getState().past).toHaveLength(2);

    // Subsequent transform must operate on the post-delete role and never resurrect deco-1
    api.applySilentTransformUpdate((current) => ({
      ...current,
      decorations: current.decorations.map((deco) =>
        deco.id === 'deco-2' ? { ...deco, x: 55 } : deco
      )
    }));
    expect(roleRef.current.decorations.map((d) => d.id)).toEqual(['deco-2']);
    expect(roleRef.current.decorations[0].x).toBe(55);
  });

  it('discards a collab-started transient transaction when collab disconnects before commit', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0, rotation: 0 })]
    });
    const roleRef = { current: initial };
    const selectedIdsRef = { current: ['deco-1'] };
    const activeRoleTxRef: { current: ActiveRoleTransaction | null } = { current: null };
    const { controller: globalHistory, getState } = createTestGlobalHistory();
    let collabActive = true;
    const collabBridge: RoleCollabBridge = {
      ...createDisconnectedCollabBridge(),
      isActive: () => collabActive,
      finishTransformPreview: () => undefined
    };

    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge,
        roleRef,
        setRoleDirect(nextRole: RoleDocument) {
          roleRef.current = nextRole;
        },
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef,
        restoreSelection: vi.fn()
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    api.beginTransient(true);
    api.applySilentTransformUpdate((current) => ({
      ...current,
      decorations: current.decorations.map((d) => (d.id === 'deco-1' ? { ...d, rotation: 30 } : d))
    }));
    // Leave collab room before slider finishes
    collabActive = false;
    api.commitTransient();

    expect(activeRoleTxRef.current).toBeNull();
    expect(getState().past).toHaveLength(0);
  });

  it('restarts transient tracking when selection expands mid-slider so all edited layers undo cleanly', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0 }), makeDecorationLayer('deco-2', { x: 10 })]
    });
    const roleRef = { current: initial };
    const selectedIdsRef = { current: ['deco-1'] };
    const activeRoleTxRef: { current: ActiveRoleTransaction | null } = { current: null };
    const { controller: globalHistory } = createTestGlobalHistory();

    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge: createDisconnectedCollabBridge(),
        roleRef,
        setRoleDirect(nextRole: RoleDocument) {
          roleRef.current = nextRole;
        },
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef,
        restoreSelection: vi.fn()
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    api.beginTransient(true);
    // Simulate Ctrl+A expanding selection while range input retains focus
    selectedIdsRef.current = ['deco-1', 'deco-2'];
    api.applySilentTransformUpdate((current) => ({
      ...current,
      decorations: current.decorations.map((d) => ({ ...d, x: d.x + 20 }))
    }));
    api.commitTransient();

    expect(roleRef.current.decorations.map((d) => d.x)).toEqual([20, 30]);
    api.undo();
    expect(roleRef.current.decorations.map((d) => d.x)).toEqual([0, 10]);
  });

  it('preserves undo history in withTransformHistory even if selectedIdsRef is temporarily stale', () => {
    const initial = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0 }), makeDecorationLayer('deco-2', { x: 10 })]
    });
    const roleRef = { current: initial };
    // Simulate stale ref holding a deleted/different ID during a synchronous transform command
    const selectedIdsRef = { current: ['deleted-id', 'deco-2'] };
    const activeRoleTxRef: { current: ActiveRoleTransaction | null } = { current: null };
    const { controller: globalHistory, getState } = createTestGlobalHistory();

    let api!: ReturnType<typeof useRoleHistoryController>;
    function Harness() {
      api = useRoleHistoryController({
        globalHistory,
        collabBridge: createDisconnectedCollabBridge(),
        roleRef,
        setRoleDirect(nextRole: RoleDocument) {
          roleRef.current = nextRole;
        },
        replaceCollapsedGroupIds: vi.fn(),
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        setSelectedLayerIds: vi.fn(),
        activeRoleTxRef,
        restoreSelection: vi.fn()
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    api.withTransformHistory(() => {
      api.applySilentTransformUpdate((current) => ({
        ...current,
        decorations: current.decorations.map((d) => (d.id === 'deco-1' ? { ...d, x: 42 } : d))
      }));
    }, ['deco-1']);

    expect(roleRef.current.decorations[0].x).toBe(42);
    expect(getState().past).toHaveLength(1);
    api.undo();
    expect(roleRef.current.decorations[0].x).toBe(0);
  });
});

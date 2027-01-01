import { describe, expect, it, vi } from 'vitest';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import type { RoleCollabBridge } from '../../types/collab';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from './editorHistoryCommands';
import type { GlobalHistoryEntry } from './editorHistoryTypes';
import { makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import { dispatchGlobalHistoryRedo, dispatchGlobalHistoryUndo } from './historyDispatcher';
import { createEmptyLayerViewState, toggleLockLayer, toggleSoloLayer } from './layerViewState';

describe('historyDispatcher', () => {
  it('dispatches composite multi-domain entries in reverse on undo and forward on redo', () => {
    const order: string[] = [];
    let role = makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 10 })] });
    const roleEntry = makeRoleHistoryEntry(makeRoleDocument({ decorations: [makeDecorationLayer('a', { x: 0 })] }), role)!;
    const pinAfter = {
      ...EMPTY_PIN_OUTLINE_DRAFT,
      pins: [{ id: 'p1', x: 1, y: 2 }]
    };

    const composite: GlobalHistoryEntry = {
      domain: 'composite',
      entries: [
        { domain: 'role', entry: roleEntry },
        { domain: 'pin-outline', before: EMPTY_PIN_OUTLINE_DRAFT, after: pinAfter }
      ]
    };

    const handlers = {
      role: {
        applyUndo: (entry: typeof roleEntry) => {
          order.push('role-undo');
          const res = resolveRoleHistoryUndo(role, entry);
          role = res.nextRole;
          return res.inverseEntry;
        },
        applyRedo: (entry: typeof roleEntry) => {
          order.push('role-redo');
          const res = resolveRoleHistoryRedo(role, entry);
          role = res.nextRole;
          return res.inverseEntry;
        }
      },
      pinOutline: {
        applyDraft: (draft: typeof pinAfter) => {
          order.push(draft.pins.length ? 'pin-redo' : 'pin-undo');
        }
      }
    };

    const undoRes = dispatchGlobalHistoryUndo(composite, handlers);
    expect(undoRes.status).toBe('applied');
    expect(order).toEqual(['pin-undo', 'role-undo']);
    expect(role.decorations[0].x).toBe(0);

    order.length = 0;
    const redoRes = dispatchGlobalHistoryRedo(undoRes.status === 'applied' ? undoRes.inverse : composite, handlers);
    expect(redoRes.status).toBe('applied');
    expect(order).toEqual(['role-redo', 'pin-redo']);
    expect(role.decorations[0].x).toBe(10);
  });

  it('carries reference image order intent in both history directions', () => {
    const image = {
      id: 'ref',
      name: 'ref.png',
      src: 'blob:ref',
      width: 1,
      height: 1,
      x: 0,
      y: 0,
      scale: 1,
      opacity: 1,
      visible: true
    };
    const before = { images: [image], selectedId: 'ref', layerOrder: ['a', 'reference-image:ref', 'b'] };
    const after = { ...before, images: [{ ...image, visible: false }] };
    const applySnapshot = vi.fn();
    const handlers = { referenceImage: { applySnapshot } };
    const visibility: GlobalHistoryEntry = { domain: 'reference-image', before, after, preserveLayerOrder: true };
    const undo = dispatchGlobalHistoryUndo(visibility, handlers);
    expect(applySnapshot).toHaveBeenLastCalledWith(before, true);
    expect(undo.status).toBe('applied');
    if (undo.status !== 'applied') throw new Error('Expected inverse');
    dispatchGlobalHistoryRedo(undo.inverse, handlers);
    expect(applySnapshot).toHaveBeenLastCalledWith(after, true);
    const reordered = { ...before, layerOrder: ['a', 'b', 'reference-image:ref'] };
    dispatchGlobalHistoryUndo({ domain: 'reference-image', before, after: reordered, preserveLayerOrder: false }, handlers);
    expect(applySnapshot).toHaveBeenLastCalledWith(before, false);
    dispatchGlobalHistoryRedo({ domain: 'reference-image', before, after: reordered }, handlers);
    expect(applySnapshot).toHaveBeenLastCalledWith(reordered, undefined);
  });

  it('restores validSelectionIds for role-crdt and skips missing tokens without aborting', () => {
    const currentRole = makeRoleDocument({
      decorations: [makeDecorationLayer('alive')]
    });
    const restoreSelection = vi.fn();
    const bridge: RoleCollabBridge = {
      isActive: () => true,
      commitDiff: () => true,
      replaceDocument: () => undefined,
      committedRole: () => currentRole,
      undo: txId => (txId === 'tx-ok' ? 'applied' : 'missing'),
      redo: txId => (txId === 'tx-ok' ? 'applied' : 'missing')
    };

    const handlers = {
      roleCrdt: {
        bridge,
        getCurrentRole: () => currentRole,
        restoreSelection
      }
    };

    expect(dispatchGlobalHistoryUndo({ domain: 'role-crdt', txId: 'tx-stale' }, handlers)).toEqual({ status: 'skip' });

    const applied = dispatchGlobalHistoryUndo(
      {
        domain: 'role-crdt',
        txId: 'tx-ok',
        selectionIds: ['alive', 'deleted-by-peer'],
        inverseSelectionIds: ['alive']
      },
      handlers
    );
    expect(applied).toEqual({
      status: 'applied',
      inverse: {
        domain: 'role-crdt',
        txId: 'tx-ok',
        selectionIds: ['alive'],
        inverseSelectionIds: ['alive', 'deleted-by-peer']
      }
    });
    expect(restoreSelection).toHaveBeenCalledWith(['alive']);
  });

  it('dispatches layer-view undo and redo cleanly', () => {
    const before = createEmptyLayerViewState();
    const after = toggleLockLayer(toggleSoloLayer(before, 'a'), 'b');
    const applyState = vi.fn();
    const handlers = { layerView: { applyState } };

    const undoRes = dispatchGlobalHistoryUndo({ domain: 'layer-view', before, after }, handlers);
    expect(undoRes.status).toBe('applied');
    expect(applyState).toHaveBeenLastCalledWith(before);

    if (undoRes.status !== 'applied') throw new Error('Expected inverse');
    dispatchGlobalHistoryRedo(undoRes.inverse, handlers);
    expect(applyState).toHaveBeenLastCalledWith(after);
  });

  it('aborts cleanly when a domain handler is not registered', () => {
    const res = dispatchGlobalHistoryUndo(
      {
        domain: 'black-area-fill',
        before: EMPTY_BLACK_AREA_FILL_DRAFT,
        after: EMPTY_BLACK_AREA_FILL_DRAFT
      },
      {}
    );
    expect(res).toEqual({ status: 'abort' });
  });

  it('aborts composite entries without partially mutating earlier leaves when a handler is missing', () => {
    const applyPinDraft = vi.fn();
    const composite: GlobalHistoryEntry = {
      domain: 'composite',
      entries: [
        { domain: 'pin-outline', before: EMPTY_PIN_OUTLINE_DRAFT, after: EMPTY_PIN_OUTLINE_DRAFT },
        { domain: 'black-area-fill', before: EMPTY_BLACK_AREA_FILL_DRAFT, after: EMPTY_BLACK_AREA_FILL_DRAFT }
      ]
    };

    expect(dispatchGlobalHistoryRedo(composite, { pinOutline: { applyDraft: applyPinDraft } })).toEqual({
      status: 'abort'
    });
    expect(applyPinDraft).not.toHaveBeenCalled();
  });
});

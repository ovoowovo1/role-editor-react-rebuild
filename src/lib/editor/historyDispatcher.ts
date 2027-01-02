import type { BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { RoleCollabBridge } from '../../types/collab';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { RoleDocument } from '../../types/role';
import type { GlobalHistoryEntry, GlobalHistoryLeafEntry, RoleHistoryEntry } from './editorHistoryTypes';
import { validSelectionIds } from './editorTransformUtils';
import type { GlobalHistoryResolveResult } from './globalHistoryCore';
import type { LayerViewState } from './layerViewState';
import type { ReferenceImageHistorySnapshot } from './referenceImageModel';

export interface HistoryDispatchHandlers {
  role?: {
    applyUndo(entry: RoleHistoryEntry): RoleHistoryEntry;
    applyRedo(entry: RoleHistoryEntry): RoleHistoryEntry;
  };
  roleCrdt?: {
    bridge?: RoleCollabBridge;
    getCurrentRole(): RoleDocument;
    restoreSelection(ids: string[]): void;
  };
  referenceImage?: {
    applySnapshot(snapshot: ReferenceImageHistorySnapshot, preserveLayerOrder?: boolean): void;
  };
  pinOutline?: {
    applyDraft(draft: PinOutlineDraft): void;
  };
  blackAreaFill?: {
    applyDraft(draft: BlackAreaFillDraft): void;
  };
  layerView?: {
    applyState(state: LayerViewState): void;
  };
}

export function createRoleHistoryDispatchHandlers(options: {
  applyUndo(entry: RoleHistoryEntry): RoleHistoryEntry;
  applyRedo(entry: RoleHistoryEntry): RoleHistoryEntry;
  bridge?: RoleCollabBridge;
  getCurrentRole(): RoleDocument;
  restoreSelection(ids: string[]): void;
}): Pick<HistoryDispatchHandlers, 'role' | 'roleCrdt'> {
  return {
    role: { applyUndo: options.applyUndo, applyRedo: options.applyRedo },
    roleCrdt: {
      bridge: options.bridge,
      getCurrentRole: options.getCurrentRole,
      restoreSelection: options.restoreSelection
    }
  };
}

type LeafResolveResult = { status: 'applied'; inverse: GlobalHistoryLeafEntry } | { status: 'skip' } | { status: 'abort' };

function swapCrdtSelection(entry: Extract<GlobalHistoryLeafEntry, { domain: 'role-crdt' }>): GlobalHistoryLeafEntry {
  if (entry.selectionIds === undefined && entry.inverseSelectionIds === undefined) {
    return entry;
  }
  return {
    domain: 'role-crdt',
    txId: entry.txId,
    selectionIds: entry.inverseSelectionIds ?? entry.selectionIds,
    inverseSelectionIds: entry.selectionIds
  };
}

function resolveLeaf(entry: GlobalHistoryLeafEntry, direction: 'undo' | 'redo', handlers: HistoryDispatchHandlers): LeafResolveResult {
  if (entry.domain === 'role-crdt') {
    const crdt = handlers.roleCrdt;
    if (!crdt) return { status: 'abort' };
    const status = direction === 'undo' ? (crdt.bridge?.undo(entry.txId) ?? 'empty') : (crdt.bridge?.redo(entry.txId) ?? 'empty');
    if (status !== 'applied') return { status: 'skip' };
    if (entry.selectionIds !== undefined) {
      const latestRole = crdt.bridge?.committedRole?.() ?? crdt.getCurrentRole();
      crdt.restoreSelection(validSelectionIds(latestRole, entry.selectionIds));
    }
    return { status: 'applied', inverse: swapCrdtSelection(entry) };
  }

  if (entry.domain === 'role') {
    if (!handlers.role) return { status: 'abort' };
    const nextEntry = direction === 'undo' ? handlers.role.applyUndo(entry.entry) : handlers.role.applyRedo(entry.entry);
    return { status: 'applied', inverse: { domain: 'role', entry: nextEntry } };
  }

  if (entry.domain === 'reference-image') {
    if (!handlers.referenceImage) return { status: 'abort' };
    handlers.referenceImage.applySnapshot(direction === 'undo' ? entry.before : entry.after, entry.preserveLayerOrder);
    return { status: 'applied', inverse: entry };
  }

  if (entry.domain === 'pin-outline') {
    if (!handlers.pinOutline) return { status: 'abort' };
    handlers.pinOutline.applyDraft(direction === 'undo' ? entry.before : entry.after);
    return { status: 'applied', inverse: entry };
  }

  if (entry.domain === 'layer-view') {
    if (!handlers.layerView) return { status: 'abort' };
    handlers.layerView.applyState(direction === 'undo' ? entry.before : entry.after);
    return { status: 'applied', inverse: entry };
  }

  if (!handlers.blackAreaFill) return { status: 'abort' };
  handlers.blackAreaFill.applyDraft(direction === 'undo' ? entry.before : entry.after);
  return { status: 'applied', inverse: entry };
}

function hasHandlerForLeaf(entry: GlobalHistoryLeafEntry, handlers: HistoryDispatchHandlers): boolean {
  switch (entry.domain) {
    case 'role-crdt':
      return Boolean(handlers.roleCrdt);
    case 'role':
      return Boolean(handlers.role);
    case 'reference-image':
      return Boolean(handlers.referenceImage);
    case 'pin-outline':
      return Boolean(handlers.pinOutline);
    case 'layer-view':
      return Boolean(handlers.layerView);
    case 'black-area-fill':
      return Boolean(handlers.blackAreaFill);
  }
}

function dispatchDirection(entry: GlobalHistoryEntry, direction: 'undo' | 'redo', handlers: HistoryDispatchHandlers): GlobalHistoryResolveResult {
  if (entry.domain !== 'composite') {
    return resolveLeaf(entry, direction, handlers);
  }

  if (entry.entries.some(leaf => !hasHandlerForLeaf(leaf, handlers))) {
    return { status: 'abort' };
  }

  const inverseEntries: GlobalHistoryLeafEntry[] = [];
  if (direction === 'undo') {
    for (let i = entry.entries.length - 1; i >= 0; i -= 1) {
      const resolved = resolveLeaf(entry.entries[i], 'undo', handlers);
      if (resolved.status === 'abort') return { status: 'abort' };
      if (resolved.status === 'applied') inverseEntries.unshift(resolved.inverse);
    }
  } else {
    for (let i = 0; i < entry.entries.length; i += 1) {
      const resolved = resolveLeaf(entry.entries[i], 'redo', handlers);
      if (resolved.status === 'abort') return { status: 'abort' };
      if (resolved.status === 'applied') inverseEntries.push(resolved.inverse);
    }
  }

  if (!inverseEntries.length) return { status: 'skip' };
  return {
    status: 'applied',
    inverse: inverseEntries.length === 1 ? inverseEntries[0] : { domain: 'composite', entries: inverseEntries }
  };
}

export function dispatchGlobalHistoryUndo(entry: GlobalHistoryEntry, handlers: HistoryDispatchHandlers): GlobalHistoryResolveResult {
  return dispatchDirection(entry, 'undo', handlers);
}

export function dispatchGlobalHistoryRedo(entry: GlobalHistoryEntry, handlers: HistoryDispatchHandlers): GlobalHistoryResolveResult {
  return dispatchDirection(entry, 'redo', handlers);
}

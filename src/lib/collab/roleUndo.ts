import { GROUP_LINEAGE, DEFERRED_UNGROUP, groupGeneration, liveUngroupIntents, TRACK_MEMBERSHIP_ORIGIN, type UngroupIntent } from './ungroupIntent';
import { ORDER_MAINTENANCE_FIELD, ORDER_MAINTENANCE_ITEMS } from './orderMaintenance';
import * as Y from 'yjs';
import type { CollabHistoryStepStatus } from '../../types/collab';
import { applyRoleDiffToYDoc, getRoleYRoots, LOCAL_YJS_ORIGIN, yDocToRoleDocument } from './roleYjsSchema';
import { roleWithUngrouped } from '../editor/editorGroupMutations';
import { rememberExplicitUngroup } from '../editor/ungroupCommandIntent';
import { advanceShadowedMemberships, canReplayDeferredVisibility, recordDeferredVisibilityAfterUndo, captureDissolvedSources, recordHistoricalMembershipReplays, removedGroupRoots, remotelyDissolvedGroups, stampRestoredGroups, type DissolvedSources, captureShadowedMemberships, filterSupersededMembershipRestores, type ShadowedMemberships } from './roleUndoMembership';

type Scalar = number | string | boolean;

export interface RoleUndoManager extends Y.UndoManager {
  beginTaggedTransaction(txId: string): void;
  endTaggedTransaction(): void;
  undoByTxId(txId?: string): CollabHistoryStepStatus;
  redoByTxId(txId?: string): CollabHistoryStepStatus;
  reconcileStacks(livePastTxIds: ReadonlySet<string>, liveFutureTxIds: ReadonlySet<string>): void;
  clearRedoStack(): void;
  clearAll(): void;
}

// Y.Map deletes concurrent losing writes. In that case UndoManager can decline
// to redo the old item but still delete the winner. Keep its predecessor until
// undo, before Yjs garbage collection discards the competing value.
export function createRoleUndoManager(doc: Y.Doc): RoleUndoManager {
  const previous = new WeakMap<Y.Item, Scalar>();
  const competing = new WeakMap<Y.Item, Scalar>();
  const competingReveal = new WeakMap<Y.Item, string>();
  let undoingUngroupGeneration: string | undefined;

  let maintenanceItems: Array<readonly [Y.Item, Y.Item]> | undefined;
  let recordingMembership = false;

  function remember(transaction: Y.Transaction) {
    maintenanceItems = transaction.meta.get(ORDER_MAINTENANCE_ITEMS);
    recordingMembership = transaction.meta.has(TRACK_MEMBERSHIP_ORIGIN);
    if (transaction.local && transaction.origin !== LOCAL_YJS_ORIGIN) return;
    let intentsByAuthor: Map<number, UngroupIntent[]> | undefined;
    let checkedReveal = false;
    function revealIntents(author: number): Iterable<UngroupIntent> {
      // The first competing visibility write may find its intent immediately.
      // Reuse a transaction-local author index on subsequent writes, retaining
      // the log's original order for overlapping intent intervals.
      if (!checkedReveal) {
        checkedReveal = true;
        return liveUngroupIntents(doc);
      }
      if (!intentsByAuthor) {
        intentsByAuthor = new Map();
        for (const intent of liveUngroupIntents(doc)) {
          const client = intent.marker.client;
          const entries = intentsByAuthor.get(client);
          if (entries) entries.push(intent);
          else intentsByAuthor.set(client, [intent]);
        }
      }
      return intentsByAuthor.get(author) ?? [];
    }
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => {
      if (!(item instanceof Y.Item) || item.parentSub === null || !item.right) return;
      const value = item.content.getContent()[0];
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return;
      if (transaction.local) {
        previous.set(item.right, value);
      } else if (item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)) {
        // A remote write already deleted on arrival lost the key conflict.
        competing.set(item, value);
        if (item.parentSub === 'visible' && value === true) {
          for (const {generation, marker, start} of revealIntents(item.id.client)) {
            if (marker.client === item.id.client && item.id.clock >= start && item.id.clock < marker.clock) {
              competingReveal.set(item, generation);
              break;
            }
          }
        }
      }
    });
  }

  // Only enable remote-map restoration for a pure reorder. Each retained
  // key must still be the local write, or carry an exact maintenance marker.
  function scopedOrderRestore(item: HistoryItem) {
    const insertions: Y.Item[] = [];
    const deletions: Y.Item[] = [];
    let marked = false;
    for (const [client, ranges] of item.insertions.clients) {
      const structs = doc.store.clients.get(client);
      if (!structs?.length) return undefined;
      for (const { clock, len } of ranges) {
        for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i].id.clock < clock + len; i++) {
          const entry = structs[i];
          if (!(entry instanceof Y.Item) || !(entry.parent instanceof Y.Map)) return undefined;
          if (entry.parentSub === 'updatedAt' && !entry.parent._item) continue;
          if (entry.parentSub !== 'orderKey') return undefined;
          if (entry.parent._item?.deleted) continue;
          const current = entry.parent._map.get('orderKey');
          const prior = entry.left;
          if (!current || current.deleted || !prior || !Y.isDeleted(item.deletions, prior.id)) continue;
          if (current !== entry) {
            const marker = entry.parent.get(ORDER_MAINTENANCE_FIELD);
            if (marker !== current.id.client + ':' + current.id.clock + '/' + entry.id.client + ':' + entry.id.clock) continue;
            marked = true;
          }
          insertions.push(entry);
          deletions.push(prior);
        }
      }
    }
    return marked ? { insertions: scopedItems(insertions), deletions: scopedItems(deletions) } : undefined;
  }

  function scopedItems(items: Y.Item[]) {
    const set = Y.createDeleteSet();
    for (const { id: { client, clock } } of items) {
      let ranges = set.clients.get(client);
      if (!ranges) {
        ranges = [];
        set.clients.set(client, ranges);
      }
      ranges.push({ clock, len: 1 });
    }
    for (const ranges of set.clients.values()) ranges.sort((a, b) => a.clock - b.clock);
    return set;
  }

  type HistoryItem = Y.UndoManager['undoStack'][number];
  function omitItems(set: HistoryItem['insertions'], skip: Set<Y.Item>) {
    const filtered = Y.createDeleteSet();
    const byClient = new Map<number, number[]>();
    for (const { id: { client, clock } } of skip) {
      if (!set.clients.has(client)) continue;
      let clocks = byClient.get(client);
      if (!clocks) {
        clocks = [];
        byClient.set(client, clocks);
      }
      clocks.push(clock);
    }
    for (const [client, ranges] of set.clients) {
      const clocks = byClient.get(client);
      if (!clocks?.length) {
        if (ranges.length) filtered.clients.set(client, ranges.map(({ clock, len }) => ({ clock, len })));
        continue;
      }
      clocks.sort((a, b) => a - b);
      const kept: typeof ranges = [];
      for (const { clock, len } of ranges) {
        // Seek to the first omitted clock in this interval, then visit only
        // omissions within it. Other intervals and authors do no extra work.
        let lo = 0, hi = clocks.length;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (clocks[mid] < clock) lo = mid + 1;
          else hi = mid;
        }
        const end = clock + len;
        let start = clock;
        for (let i = lo; i < clocks.length && clocks[i] < end; i++) {
          const omit = clocks[i];
          if (omit < start) continue;
          if (omit > start) kept.push({ clock: start, len: omit - start });
          start = omit + 1;
        }
        if (start < end) kept.push({ clock: start, len: end - start });
      }
      if (kept.length) filtered.clients.set(client, kept);
    }
    return filtered;
  }

  function omitMaintenance(item: HistoryItem) {
    const inserted = new Set<Y.Item>();
    const deleted = new Set<Y.Item>();
    for (const [head, marker] of maintenanceItems ?? []) {
      if (!Y.isDeleted(item.insertions, head.id) || !Y.isDeleted(item.insertions, marker.id)) continue;
      inserted.add(marker);
      inserted.add(head);
      if (marker.left) deleted.add(marker.left);
      if (head.left) deleted.add(head.left);
    }
    if (!inserted.size) return;
    item.insertions = omitItems(item.insertions,inserted);
    item.deletions = omitItems(item.deletions,deleted);
  }

  const sourcesByHistory = new WeakMap<HistoryItem,DissolvedSources>();
  const shadowedByHistory = new WeakMap<HistoryItem, ShadowedMemberships>();
  const concurrentUngroupByRedo = new WeakMap<HistoryItem, { id: string; generation: string }>();
  class TaggedRoleUndoManager extends Y.UndoManager implements RoleUndoManager {
    private pendingSources: DissolvedSources | undefined;
    private pendingShadowed: ShadowedMemberships | undefined;
    private activeTxId: string | null = null;
    private pendingConcurrentUngroup: { id: string; generation: string } | undefined;
    private pendingInverseTxId: string | null = null;

    private readonly handleStackItemAdded = (event: {
      stackItem: HistoryItem;
      type: 'undo' | 'redo';
      origin: unknown;
    }) => {
      if (event.origin === this && event.type === 'redo' && this.pendingConcurrentUngroup) {
        concurrentUngroupByRedo.set(event.stackItem, this.pendingConcurrentUngroup);
      }
      if (event.origin === this && this.pendingSources) sourcesByHistory.set(event.stackItem, this.pendingSources);
      if (event.origin === this && this.pendingShadowed) {
        shadowedByHistory.set(event.stackItem, this.pendingShadowed);
      }
      if (event.origin === this && this.pendingInverseTxId !== null) {
        event.stackItem.meta.set('txId', this.pendingInverseTxId);
        return;
      }
      if (event.type === 'undo' && event.origin === LOCAL_YJS_ORIGIN) {
        omitMaintenance(event.stackItem);
        if (recordingMembership) {
          const roots = removedGroupRoots(doc, event.stackItem);
          const sources = captureDissolvedSources(doc, event.stackItem, roots);
          if (sources) sourcesByHistory.set(event.stackItem, sources);
        }
        if (this.activeTxId !== null) event.stackItem.meta.set('txId', this.activeTxId);
      }
    };

    constructor() {
      super(doc, {
        trackedOrigins: new Set([LOCAL_YJS_ORIGIN]),
        captureTransaction: (transaction) =>
          transaction.origin !== LOCAL_YJS_ORIGIN || transaction.changed.size > 0,
        captureTimeout: 0,
        deleteFilter(item) {
          // Normal undo has already replaced (and deleted) this item. Never
          // restore a newly inserted key, an entire layer or a removed parent.
          if (
            !item.deleted &&
            item.parentSub !== null &&
            item.parent instanceof Y.Map &&
            !item.parent._item?.deleted
          ) {
            // Undoing a subsequent edit creates a fresh item for the original
            // write. Follow only its redone chain, never an unrelated older edit.
            let original = item;
            for (let left = item.left; left && !previous.has(original); left = left.left) {
              if (left.redone && Y.compareIDs(left.redone, original.id)) original = left;
            }
            const prior = previous.get(original);
            if (prior !== undefined) {
              const predecessor = original.left;
              const fallback = predecessor && !(undoingUngroupGeneration && competingReveal.get(predecessor) === undoingUngroupGeneration)
                ? competing.get(predecessor) : undefined;
              item.parent.set(item.parentSub, fallback ?? prior);
            }
          }
          return true;
        }
      });
      this.on('stack-item-added', this.handleStackItemAdded);
    }

    beginTaggedTransaction(txId: string): void {
      this.activeTxId = txId;
    }

    endTaggedTransaction(): void {
      this.activeTxId = null;
    }

    // Yjs normally skips overwritten entries until it finds a visible edit.
    // The editor consumes exactly one history entry, including when another
    // user's write has superseded it. Never pop an unrelated earlier action.
    private runSingleHistoryAt(direction: 'undo' | 'redo', index: number) {
      const key = direction === 'undo' ? 'undoStack' : 'redoStack';
      const stack = this[key];
      const item = stack[index];
      const txId = item.meta.get('txId');
      const originalDeletions = item.deletions;
      const originalInsertions = item.insertions;
      const shadowed = shadowedByHistory.get(item);
      const roots = direction === 'undo' ? removedGroupRoots(doc,item) : undefined;
      const pendingUngroup = roots && remotelyDissolvedGroups(doc,item,roots);
      const blocked = pendingUngroup?.blocked;
      if (roots?.size === 1 && pendingUngroup?.explicit.size === 1) {
        const [id, entry] = roots.entries().next().value ?? [];
        const generation = entry ? groupGeneration(entry) : undefined;
        if (id && generation && pendingUngroup.explicit.has(generation)) {
          this.pendingConcurrentUngroup = { id, generation };
          undoingUngroupGeneration = generation;
        }
      }
      const sources = sourcesByHistory.get(item) ?? (roots && captureDissolvedSources(doc,item,roots));
      this.pendingSources = sources;
      this.pendingShadowed = direction === 'redo' ? shadowed : shadowed
        ? advanceShadowedMemberships(doc, shadowed)
        : captureShadowedMemberships(doc, item, blocked);
      item.deletions = filterSupersededMembershipRestores(doc, item, direction === 'redo' ? shadowed : undefined, blocked, direction === 'redo' ? sources : undefined, pendingUngroup?.latent, pendingUngroup?.explicit);
      stack.splice(index, 1);
      this.pendingInverseTxId = typeof txId === 'string' ? txId : null;
      this[key] = [item];
      const priorIgnore = this.ignoreRemoteMapChanges;
      const scopedOrder = direction === 'undo' ? scopedOrderRestore(item) : undefined;
      if (scopedOrder) {
        item.insertions = scopedOrder.insertions;
        item.deletions = scopedOrder.deletions;
        this.ignoreRemoteMapChanges = true;
      }
      try {
        if (direction === 'redo') {
          const concurrent = concurrentUngroupByRedo.get(item);
          const current = concurrent && getRoleYRoots(doc).groups.get(concurrent.id);
          if (concurrent && current?.get(DEFERRED_UNGROUP) === true && current.get(GROUP_LINEAGE) === concurrent.generation) {
            const before = yDocToRoleDocument(doc);
            if (before.groups?.some(group => group.id === concurrent.id)) {
              const after = roleWithUngrouped(before, concurrent.id);
              const { decorations } = getRoleYRoots(doc);
              const replay = after.decorations === before.decorations ? after : {
                ...after,
                decorations: after.decorations.map((layer, index) =>
                  layer === before.decorations[index] || canReplayDeferredVisibility(current, decorations.get(layer.id))
                    ? layer : before.decorations[index])
              };
              this.redoing = true;
              try {
                if (applyRoleDiffToYDoc(doc, before, rememberExplicitUngroup(replay, concurrent.id), this)) return item;
              } finally {
                this.redoing = false;
              }
            }
          }
          const result = super.redo();
          if (result && sources) recordHistoricalMembershipReplays(doc, sources, item);
          return result;
        }
        const result = super.undo();
        if (result && roots?.size && (sources || pendingUngroup?.latent.size)) {
          stampRestoredGroups(doc, roots, new Set([...(sources?.values() ?? []), ...(pendingUngroup?.latent ?? [])]), pendingUngroup?.latent, pendingUngroup?.intents);
        }
        if (result && roots?.size) {
          const inverse = this.redoStack[this.redoStack.length - 1];
          if (inverse) recordDeferredVisibilityAfterUndo(doc, inverse, roots);
        }
        return result;
      } finally {
        this.ignoreRemoteMapChanges = priorIgnore;
        item.insertions = originalInsertions;
        item.deletions = originalDeletions;
        this[key] = stack;
        this.pendingInverseTxId = null;
        this.pendingShadowed = undefined;
        this.pendingSources = undefined;
        this.pendingConcurrentUngroup = undefined;
        undoingUngroupGeneration = undefined;
      }
    }

    override undo() {
      if (!this.undoStack.length) return null;
      return this.runSingleHistoryAt('undo', this.undoStack.length - 1);
    }

    override redo() {
      if (!this.redoStack.length) return null;
      return this.runSingleHistoryAt('redo', this.redoStack.length - 1);
    }

    undoByTxId(txId?: string): CollabHistoryStepStatus {
      if (!this.undoStack.length) return txId !== undefined ? 'missing' : 'empty';
      if (txId === undefined) {
        this.undo();
        return 'applied';
      }
      for (let i = this.undoStack.length - 1; i >= 0; i -= 1) {
        if (this.undoStack[i].meta.get('txId') === txId) {
          this.runSingleHistoryAt('undo', i);
          return 'applied';
        }
      }
      return 'missing';
    }

    redoByTxId(txId?: string): CollabHistoryStepStatus {
      if (!this.redoStack.length) return txId !== undefined ? 'missing' : 'empty';
      if (txId === undefined) {
        this.redo();
        return 'applied';
      }
      for (let i = this.redoStack.length - 1; i >= 0; i -= 1) {
        if (this.redoStack[i].meta.get('txId') === txId) {
          this.runSingleHistoryAt('redo', i);
          return 'applied';
        }
      }
      return 'missing';
    }

    reconcileStacks(livePastTxIds: ReadonlySet<string>, liveFutureTxIds: ReadonlySet<string>): void {
      if (this.undoStack.length) {
        this.undoStack = this.undoStack.filter((item) => {
          const txId = item.meta.get('txId');
          return typeof txId !== 'string' || livePastTxIds.has(txId);
        });
      }
      if (this.redoStack.length) {
        this.redoStack = this.redoStack.filter((item) => {
          const txId = item.meta.get('txId');
          return typeof txId !== 'string' || liveFutureTxIds.has(txId);
        });
      }
    }

    clearRedoStack(): void {
      this.redoStack.length = 0;
    }

    clearAll(): void {
      this.clear(true, true);
    }

    override destroy() {
      this.off('stack-item-added', this.handleStackItemAdded);
      doc.off('afterTransaction', remember);
      super.destroy();
    }
  }

  doc.on('afterTransaction', remember);
  return new TaggedRoleUndoManager();
}

import * as Y from 'yjs';
import type { CollabHistoryStepStatus } from '../../types/collab';
import { LOCAL_YJS_ORIGIN } from './roleYjsSchema';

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

  function remember(transaction: Y.Transaction) {
    if (transaction.local && transaction.origin !== LOCAL_YJS_ORIGIN) return;
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => {
      if (!(item instanceof Y.Item) || item.parentSub === null || !item.right) return;
      const value = item.content.getContent()[0];
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return;
      if (transaction.local) {
        previous.set(item.right, value);
      } else if (item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)) {
        // A remote write already deleted on arrival lost the key conflict.
        competing.set(item, value);
      }
    });
  }

  class TaggedRoleUndoManager extends Y.UndoManager implements RoleUndoManager {
    private activeTxId: string | null = null;
    private pendingInverseTxId: string | null = null;

    private readonly handleStackItemAdded = (event: {
      stackItem: { meta: Map<unknown, unknown> };
      type: 'undo' | 'redo';
      origin: unknown;
    }) => {
      if (event.origin === this && this.pendingInverseTxId !== null) {
        event.stackItem.meta.set('txId', this.pendingInverseTxId);
        return;
      }
      if (event.type === 'undo' && event.origin === LOCAL_YJS_ORIGIN && this.activeTxId !== null) {
        event.stackItem.meta.set('txId', this.activeTxId);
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
              const fallback = original.left && competing.get(original.left);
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
    private runSingleUndoAt(index: number) {
      const stack = this.undoStack;
      const [item] = stack.splice(index, 1);
      const txId = item.meta.get('txId');
      this.pendingInverseTxId = typeof txId === 'string' ? txId : null;
      this.undoStack = [item];
      try {
        return super.undo();
      } finally {
        this.undoStack = stack;
        this.pendingInverseTxId = null;
      }
    }

    private runSingleRedoAt(index: number) {
      const stack = this.redoStack;
      const [item] = stack.splice(index, 1);
      const txId = item.meta.get('txId');
      this.pendingInverseTxId = typeof txId === 'string' ? txId : null;
      this.redoStack = [item];
      try {
        return super.redo();
      } finally {
        this.redoStack = stack;
        this.pendingInverseTxId = null;
      }
    }

    override undo() {
      if (!this.undoStack.length) return null;
      return this.runSingleUndoAt(this.undoStack.length - 1);
    }

    override redo() {
      if (!this.redoStack.length) return null;
      return this.runSingleRedoAt(this.redoStack.length - 1);
    }

    undoByTxId(txId?: string): CollabHistoryStepStatus {
      if (!this.undoStack.length) return txId !== undefined ? 'missing' : 'empty';
      if (txId === undefined) {
        this.undo();
        return 'applied';
      }
      for (let i = this.undoStack.length - 1; i >= 0; i -= 1) {
        if (this.undoStack[i].meta.get('txId') === txId) {
          this.runSingleUndoAt(i);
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
          this.runSingleRedoAt(i);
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

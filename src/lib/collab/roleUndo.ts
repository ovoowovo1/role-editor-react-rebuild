import * as Y from 'yjs';
import { LOCAL_YJS_ORIGIN } from './roleYjsSchema';

type Scalar = number | string | boolean;

// Y.Map deletes concurrent losing writes. In that case UndoManager can decline
// to redo the old item but still delete the winner. Keep its predecessor until
// undo, before Yjs garbage collection discards the competing value.
export function createRoleUndoManager(doc: Y.Doc): Y.UndoManager {
  const previous = new WeakMap<Y.Item, Scalar>();
  const competing = new WeakMap<Y.Item, Scalar>();

  function remember(transaction: Y.Transaction) {
    if (transaction.local && transaction.origin !== LOCAL_YJS_ORIGIN) return;
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, item => {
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

  class RoleUndoManager extends Y.UndoManager {
    // Yjs normally skips overwritten entries until it finds a visible edit.
    // The editor consumes exactly one history entry, including when another
    // user's write has superseded it. Never pop an unrelated earlier action.
    override undo() {
      const stack = this.undoStack;
      if (!stack.length) return null;
      this.undoStack = [stack.pop()!];
      try {
        return super.undo();
      } finally {
        this.undoStack = stack;
      }
    }

    override redo() {
      const stack = this.redoStack;
      if (!stack.length) return null;
      this.redoStack = [stack.pop()!];
      try {
        return super.redo();
      } finally {
        this.redoStack = stack;
      }
    }

    override destroy() {
      doc.off('afterTransaction', remember);
      super.destroy();
    }
  }
  doc.on('afterTransaction', remember);
  return new RoleUndoManager(doc, {
    trackedOrigins: new Set([LOCAL_YJS_ORIGIN]),
    captureTransaction: transaction => transaction.origin !== LOCAL_YJS_ORIGIN || transaction.changed.size > 0,
    captureTimeout: 0,
    deleteFilter(item) {
      // Normal undo has already replaced (and deleted) this item. Never
      // restore a newly inserted key, an entire layer or a removed parent.
      if (!item.deleted && item.parentSub !== null && item.parent instanceof Y.Map &&
          !item.parent._item?.deleted) {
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
}

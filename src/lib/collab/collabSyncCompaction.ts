import * as Y from 'yjs';
import { Y_ROOT_IMPORTS } from './role-yjs/roots';
import { hasPendingStoreState, yTypeItem } from './yjsInternals';

/**
 * Live map items and a single live role-import envelope have no missing
 * contents for the no-history copy to collect. Already collected structs
 * also have no payload to reclaim. The original delete set
 * still carries deletions below the peer clock. Keep compaction available
 * for arbitrary sequences, multiple envelopes and missing dependencies.
 */
export function mayShrinkSyncUpdate(doc: Y.Doc, vector: Uint8Array): boolean {
  if (hasPendingStoreState(doc) || doc.subdocs.size > 0) return true;
  const { clients } = doc.store;
  const clocks = Y.decodeStateVector(vector);
  const imports = doc.share.get(Y_ROOT_IMPORTS);
  let hasImportEnvelope = false;
  for (const [client, structs] of clients) {
    const known = clocks.get(client) ?? 0;
    const last = structs.at(-1);
    if (!last || known >= last.id.clock + last.length) continue;
    for (let index = Y.findIndexSS(structs, known); index < structs.length; index += 1) {
      const item = structs[index];
      if (item instanceof Y.GC) continue;
      if (!(item instanceof Y.Item) || item.redone !== null) return true;
      if (item.deleted) {
        // A nested tombstone under a deleted parent can still collapse
        // into a GC span; keep the compactor for that case.
        if (!(item.content instanceof Y.ContentDeleted) || !(item.parent instanceof Y.AbstractType) ||
            yTypeItem(item.parent)?.deleted) return true;
        continue;
      }
      if (item.length !== 1) return true;
      if (item.parentSub !== null) continue;
      if (hasImportEnvelope || item.parent !== imports || !(item.content instanceof Y.ContentType) ||
          !(item.content.type instanceof Y.Map)) return true;
      hasImportEnvelope = true;
    }
  }
  return false;
}

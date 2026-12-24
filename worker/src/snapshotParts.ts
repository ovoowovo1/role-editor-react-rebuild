import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { equalBytes } from '../../src/lib/collab/byteEquality';

// Use a conservative part size only after an actual single-row size error.
// Each part must be a normal Yjs V1 update, not a raw byte slice. This lets
// existing readers replay the first part as snapshot and the rest as journal.
export const SNAPSHOT_PART_BYTES = 1024 * 1024;

export function splitSnapshotParts(
  snapshot: Uint8Array,
  maxBytes = SNAPSHOT_PART_BYTES
): Uint8Array[] | null {
  if (snapshot.byteLength <= maxBytes) return null;
  const { structs, ds } = Y.decodeUpdate(snapshot);
  const parts: Uint8Array[] = [];
  const appendRange = (start: number, end: number): boolean => {
    const runs: Array<{ start: number; end: number }> = [];
    for (let i = start; i < end; i++) {
      const id = structs[i].id;
      const last = runs.at(-1);
      if (last && structs[last.start].id.client === id.client) {
        const prev = structs[i - 1];
        if (prev.id.clock + prev.length !== id.clock) return false;
        last.end = i + 1;
      } else {
        runs.push({ start: i, end: i + 1 });
      }
    }
    const encoder = new Y.UpdateEncoderV1();
    encoding.writeVarUint(encoder.restEncoder, runs.length);
    for (const run of runs) {
      const { id } = structs[run.start];
      encoding.writeVarUint(encoder.restEncoder, run.end - run.start);
      encoder.writeClient(id.client);
      encoding.writeVarUint(encoder.restEncoder, id.clock);
      for (let i = run.start; i < run.end; i++) structs[i].write(encoder, 0);
    }
    // Write deletions separately, after all of their referenced structs.
    encoding.writeVarUint(encoder.restEncoder, 0);
    const part = encoder.toUint8Array();
    if (part.byteLength <= maxBytes) {
      parts.push(part);
      return true;
    }
    if (end - start < 2) return false;
    const split = start + Math.floor((end - start) / 2);
    return appendRange(start, split) && appendRange(split, end);
  };
  const stride = Math.max(1, Math.floor(structs.length * maxBytes / snapshot.byteLength));
  for (let start = 0; start < structs.length; start += stride) {
    if (!appendRange(start, Math.min(structs.length, start + stride))) return null;
  }
  if (ds.clients.size) {
    const encoder = new Y.UpdateEncoderV1();
    encoding.writeVarUint(encoder.restEncoder, 0);
    encoding.writeVarUint(encoder.restEncoder, ds.clients.size);
    for (const [client, ranges] of [...ds.clients].sort((a, b) => b[0] - a[0])) {
      encoder.resetDsCurVal();
      encoder.writeClient(client);
      encoding.writeVarUint(encoder.restEncoder, ranges.length);
      for (const range of ranges) {
        encoder.writeDsClock(range.clock);
        encoder.writeDsLen(range.len);
      }
    }
    const deletion = encoder.toUint8Array();
    if (deletion.byteLength > maxBytes) return null;
    parts.push(deletion);
  }
  // Do not install a split checkpoint unless the ordinary reader can recover
  // the exact state, including identities, deletions and any unresolved data.
  if (parts.length < 2) return null;
  const check = new Y.Doc();
  try {
    for (const part of parts) Y.applyUpdate(check, part);
    const recovered = Y.encodeStateAsUpdate(check);
    return equalBytes(recovered, snapshot) ? parts : null;
  } finally {
    check.destroy();
  }
}

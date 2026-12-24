// Exact equality for immutable encoded CRDT updates or snapshots. The
// Uint32 path avoids a callback for every encoded byte in a large checkpoint.
export function equalBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.byteLength !== right.byteLength) return false;
  const length = left.byteLength;
  if (length && (left[0] !== right[0] || left[length - 1] !== right[length - 1])) return false;
  let start = 0;
  if (length >= 64) {
    const count = Math.floor(length / 4);
    if (left.byteOffset % 4 === 0 && right.byteOffset % 4 === 0) {
      const a = new Uint32Array(left.buffer, left.byteOffset, count);
      const b = new Uint32Array(right.buffer, right.byteOffset, count);
      for (let i = 0; i < count; i++) if (a[i] !== b[i]) return false;
    } else {
      // Update slices can begin at an unaligned offset in a message buffer.
      // Compare equal byte order on both views without copying either slice.
      const a = new DataView(left.buffer, left.byteOffset, length);
      const b = new DataView(right.buffer, right.byteOffset, length);
      for (let i = 0; i < count; i++) if (a.getUint32(i * 4) !== b.getUint32(i * 4)) return false;
    }
    start = count * 4;
  }
  for (let i = start; i < length; i++) if (left[i] !== right[i]) return false;
  return true;
}

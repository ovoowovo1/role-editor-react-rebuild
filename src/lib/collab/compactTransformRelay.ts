import { isCompactTransformFlags, LIVE_MOTION_LIMIT } from './compactTransformProtocol';
import { isValidCompactTransformMaskAndCount, varUintByteLength } from './compactTransformHeader';
import * as dec from 'lib0/decoding';

/** Preflight exact legacy size and geometry without materializing layer objects. */
export function compactRelay(bytes: Uint8Array, sequenceAt: number) {
  const d = dec.createDecoder(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scanNumbers = (n: number) => {
    const stop = d.pos + n * 8;
    if (stop > bytes.length) throw new Error('Unfinished geometry');
    for (; d.pos < stop; d.pos += 8) {
      if (!Number.isFinite(view.getFloat64(d.pos))) throw new Error('Nonfinite geometry');
    }
  };
  const scanString = () => {
    const n = dec.readVarUint(d);
    const at = d.pos;
    if (n > bytes.length - at) throw new Error('Unfinished string');
    d.pos += n;
    return at;
  };
  d.pos = sequenceAt;
  const sequence = dec.readVarUint(d);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return;
  const flagOffset = d.pos,
    flag = dec.readUint8(d);
  if (!isCompactTransformFlags(flag)) return;
  if ((flag & 1) !== 0) scanNumbers(2);
  scanString(); // drag ID
  scanNumbers(2);
  const count = dec.readVarUint(d);
  const headerEnd = d.pos;
  const mask = dec.readUint8(d);
  if (!isValidCompactTransformMaskAndCount(mask, count, 0, headerEnd)) return;
  const prefixAt = scanString(),
    prefixSize = d.pos - prefixAt;
  for (let i = prefixAt; i < d.pos; i++) if (bytes[i] >= 128) return;
  if (!isValidCompactTransformMaskAndCount(mask, count, prefixSize, headerEnd)) return;
  const commonAt = d.pos;
  let commonCount = 0;
  for (let f = 0; f < 5; f++) if (mask & (1 << f)) commonCount++;
  scanNumbers(commonCount);
  const rowsAt = d.pos;
  let length = headerEnd;
  for (let i = 0; i < count; i++) {
    const at = scanString(),
      idLength = prefixSize + d.pos - at;
    length += varUintByteLength(idLength) + idLength + 40;
    if (length > LIVE_MOTION_LIMIT) return;
    scanNumbers(5 - commonCount);
  }
  if (d.pos !== bytes.length) return;
  return () => {
    const canonical = new Uint8Array(length);
    canonical.set(bytes.subarray(0, headerEnd));
    canonical[flagOffset] = flag - 16;
    d.pos = rowsAt;
    let dest = headerEnd;
    const prefix = bytes.subarray(prefixAt, prefixAt + prefixSize);
    const out = new DataView(canonical.buffer);
    for (let i = 0; i < count; i++) {
      const at = scanString(),
        suffixLen = d.pos - at;
      let size = prefixSize + suffixLen;
      while (size >= 128) {
        canonical[dest++] = (size & 127) | 128;
        size >>>= 7;
      }
      canonical[dest++] = size;
      canonical.set(prefix, dest);
      dest += prefixSize;
      canonical.set(bytes.subarray(at, d.pos), dest);
      dest += suffixLen;
      let whichCommon = commonAt;
      for (let f = 0; f < 5; f++) {
        let numberAt = d.pos;
        if (mask & (1 << f)) {
          numberAt = whichCommon;
          whichCommon += 8;
        } else d.pos += 8;
        out.setUint32(dest, view.getUint32(numberAt));
        out.setUint32(dest + 4, view.getUint32(numberAt + 4));
        dest += 8;
      }
    }
    return canonical;
  };
}

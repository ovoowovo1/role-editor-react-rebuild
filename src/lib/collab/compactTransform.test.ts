import { describe, expect, it } from 'vitest';
import * as decoding from 'lib0/decoding';
import { encodeCompact } from './compactTransform';
import { compactRelay } from './compactTransformRelay';
import { decodeMotion, encodeMotion } from './livePresence';

const client = 810001;
const sample = (count: number) => ({
  sequence: 17,
  cursor: { x: -0, y: Number.MIN_VALUE },
  dragPreview: {
    dragId: '層 🦊',
    transform: true as const,
    dx: 0,
    dy: -0,
    items: Array.from({ length: count }, (_, i) => ({
      id: 'layer-shared-' + i.toString(36) + '雪'.repeat(i % 2 ? 49 : 37),
      x: i / 11,
      y: -i / 17,
      rotation: 13,
      scaleX: 1.2,
      scaleY: -0
    }))
  }
});

describe('compact transform transport', () => {
  it('preserves Float64 and expands to exact legacy bytes only for legacy recipients', () => {
    const motion = sample(128);
    const legacy = encodeMotion(client, motion, true);
    const compact = encodeCompact(client, motion)!;
    expect(compact.byteLength).toBeLessThan(legacy.byteLength);
    expect(decodeMotion(compact.subarray(1), new Map())).toBeUndefined();
    expect(decodeMotion(compact.subarray(1), new Map(), true)).toEqual({
      client,
      ...motion
    });
    expect(decodeMotion(compact.subarray(1), new Map([[client, motion]]), true)).toBeUndefined();
    const d = decoding.createDecoder(compact);
    decoding.readUint8(d);
    expect(decoding.readVarUint(d)).toBe(client);
    expect(compactRelay(compact, d.pos)?.()).toEqual(legacy);
  });

  it('maintains the legacy motion size limit even when the compact packet fits', () => {
    const motion = sample(1000);
    for (const item of motion.dragPreview.items) item.id = 'prefix'.repeat(180) + item.id;
    const legacy = encodeMotion(client, motion, true);
    const compact = encodeCompact(client, motion)!;
    expect(legacy.length).toBeGreaterThan(1_048_576);
    expect(compact.length).toBeLessThan(1_048_576);
    const d = decoding.createDecoder(compact);
    decoding.readUint8(d);
    decoding.readVarUint(d);
    expect(compactRelay(compact, d.pos)).toBeUndefined();
  });

  it('keeps small transforms and clear on the original transport', () => {
    expect(encodeCompact(client, sample(1))).toBeNull();
    expect(encodeCompact(client, { ...sample(32), dragPreview: null })).toBeNull();
  });
});

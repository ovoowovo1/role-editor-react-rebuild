import { afterEach, describe, expect, it, vi } from 'vitest';
import { gzip } from 'pako';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { RoleThumbnailCapture } from '../stage/fullRoleRenderer';
import type { DecorationLayer, RoleDocument } from '../../types/role';
import { createTwroleBlobWithThumb } from './legacyTwroleExport';
import { parseRoleFileWithWorkerFallback } from './roleImportClient';
import { normalizeImportedRole, parseRoleBytes } from './roleSerializationImport';
import { decodeRolePayload } from './rolePayloadDecoder';
import { isMissingDecoAssetId, makeMissingDecoAssetId } from './roleSerializationLegacy';

vi.mock('../stage/fullRoleRenderer', () => ({
  captureRoleThumbnail: vi.fn(async (_role: unknown, capture: (rendered: RoleThumbnailCapture) => unknown) =>
    capture({
      encodeSourcePng: () => 'data:image/png;base64,cm9sZS1zZXJpYWxpemF0aW9u',
      imageData: null,
      width: 256,
      height: 256,
      nonTransparentBounds: { minX: 100, minY: 100, maxX: 101, maxY: 101 }
    }))
}));

function layer(id: string, patch: Partial<DecorationLayer> = {}): DecorationLayer {
  return {
    id,
    code: id,
    assetId: id,
    name: id,
    x: 1,
    y: 2,
    scaleX: 1,
    scaleY: 1,
    rotation: 90,
    visible: true,
    opacity: 1,
    ...patch
  };
}

function role(patch: Partial<RoleDocument> = {}): RoleDocument {
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'twilight',
    gender: 'male',
    positionRange: 60,
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 1, hand: 1, foot: 1, cape: 1 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: ['a', HEAD_LAYER_ID, 'b'],
    headLayer: { x: 3, y: 4, scaleX: 1.2, scaleY: 1.2, rotation: 45, visible: true, opacity: 1 },
    decorations: [layer('a'), layer('b')],
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

function withTwroleHeader(compressed: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(compressed.length + 2);
  bytes.set([0, 1]);
  bytes.set(compressed, 2);
  return bytes;
}

function mockFile(bytes: Uint8Array) {
  const arrayBuffer = vi.fn(async () => bytes.slice().buffer as ArrayBuffer);
  return { file: { name: 'role.twrole', arrayBuffer } as unknown as File, arrayBuffer };
}

type WorkerMode = 'success' | 'response-error' | 'error';

function installWorker(mode: WorkerMode, postedBuffers: ArrayBuffer[] = []) {
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;

    postMessage(message: { type: string; bytes: ArrayBuffer }, transfer: Transferable[]) {
      postedBuffers.push(message.bytes);
      expect(transfer).toEqual([message.bytes]);
      const delivered = structuredClone(message, { transfer });
      if (mode === 'success') {
        this.onmessage?.({
          data: { type: 'parse-role-ok', result: parseRoleBytes(new Uint8Array(delivered.bytes)) }
        } as MessageEvent);
      } else if (mode === 'response-error') {
        this.onmessage?.({ data: { type: 'parse-role-error', error: 'worker parse failed' } } as MessageEvent);
      } else {
        this.onerror?.({ message: 'worker crashed' } as ErrorEvent);
      }
    }

    terminate() {}
  }
  vi.stubGlobal('Worker', FakeWorker);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('role serialization', () => {
  it('normalizes unknown and malformed envelopes without throwing', () => {
    expect(normalizeImportedRole(null).role.decorations).toEqual([]);
    expect(normalizeImportedRole(42).role.decorations).toEqual([]);
    expect(normalizeImportedRole({ data: { schemaVersion: 1, parts: null, decorations: 'invalid' } }).role.schemaVersion).toBe(1);
  });

  it('marks unknown deco ids as missing placeholders', () => {
    const assetId = makeMissingDecoAssetId('missing_deco');

    expect(assetId).toBe('deco:missing:missing_deco');
    expect(isMissingDecoAssetId(assetId)).toBe(true);
    expect(isMissingDecoAssetId('normal')).toBe(false);
  });

  it('normalizes legacy schema v1 roles with headLayerIndex and warns about missing deco symbols', () => {
    const legacyBase = role({
      positionRange: '20000' as unknown as number,
      decorations: [
        { id: 'm1', code: 'missing_deco', x: '5', y: '6', sx: '-2', sy: '0.5', r: Math.PI / 2 }
      ] as unknown as DecorationLayer[]
    });
    const { layerOrder: _omit, ...legacyWithoutLayerOrder } = legacyBase;
    const result = normalizeImportedRole({
      ...legacyWithoutLayerOrder,
      headLayerIndex: '99'
    });

    expect(result.role.positionRange).toBe(10000);
    expect(result.role.layerOrder).toEqual(['m1', HEAD_LAYER_ID]);
    expect(result.role.decorations[0]).toMatchObject({
      code: 'missing_deco',
      x: 5,
      y: 6,
      scaleX: -2,
      scaleY: 0.5,
      rotation: 90
    });
    expect(isMissingDecoAssetId(result.role.decorations[0].assetId)).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('Missing deco symbols'))).toBe(true);
  });

  it('prefers explicit layerOrder over legacy headLayerIndex and syncs decorations order on v1 import', () => {
    const result = normalizeImportedRole({
      ...role({
        decorations: [layer('a'), layer('b')],
        layerOrder: ['b', HEAD_LAYER_ID, 'a']
      }),
      headLayerIndex: 0
    });

    expect(result.role.layerOrder).toEqual(['b', HEAD_LAYER_ID, 'a']);
    expect(result.role.decorations.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('parses JSON role bytes', () => {
    const bytes = new TextEncoder().encode(JSON.stringify(role({ name: 'json-role' })));

    const result = parseRoleBytes(bytes);

    expect(result.role.name).toBe('json-role');
    expect(result.role.decorations).toHaveLength(2);
  });

  it('decodes JSON, header+gzip, raw gzip, and base64 gzip to identical roles', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const json = JSON.stringify(role({ name: 'gzip-role' }));
    const jsonBytes = new TextEncoder().encode(json);
    const compressed = gzip(json);
    const base64 = Buffer.from(compressed).toString('base64');
    const formats = [
      jsonBytes,
      withTwroleHeader(compressed),
      compressed,
      new TextEncoder().encode(base64)
    ];
    const expectedPayload = JSON.parse(json);
    const expectedResult = parseRoleBytes(jsonBytes);

    for (const bytes of formats) {
      expect(decodeRolePayload(bytes)).toEqual(expectedPayload);
      expect(parseRoleBytes(bytes)).toEqual(expectedResult);
    }
  });

  it('terminates a stalled import worker and retries from the original buffer', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    vi.stubGlobal('Worker', class {
      terminate = terminate;
      postMessage() {}
    });
    const { file, arrayBuffer } = mockFile(new TextEncoder().encode(JSON.stringify(role({ name: 'stalled' }))));
    const pending = parseRoleFileWithWorkerFallback(file);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect((await pending).role.name).toBe('stalled');
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it('uses one file read and a transferable copy when the worker succeeds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const bytes = new TextEncoder().encode(JSON.stringify(role({ name: 'worker-role' })));
    const { file, arrayBuffer } = mockFile(bytes);
    const postedBuffers: ArrayBuffer[] = [];
    installWorker('success', postedBuffers);

    const result = await parseRoleFileWithWorkerFallback(file);

    expect(result).toEqual(parseRoleBytes(bytes));
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
    expect(postedBuffers).toHaveLength(1);
    expect(postedBuffers[0]).not.toBe(bytes.buffer);
    expect(postedBuffers[0].byteLength).toBe(0);
    expect(bytes.byteLength).toBeGreaterThan(0);
  });

  it('falls back with the retained bytes when the Worker constructor fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const bytes = new TextEncoder().encode(JSON.stringify(role({ name: 'constructor-fallback' })));
    const { file, arrayBuffer } = mockFile(bytes);
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('Worker unavailable');
      }
    });

    const result = await parseRoleFileWithWorkerFallback(file);

    expect(result).toEqual(parseRoleBytes(bytes));
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it('falls back with the retained bytes when the worker emits an error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const bytes = new TextEncoder().encode(JSON.stringify(role({ name: 'error-fallback' })));
    const { file, arrayBuffer } = mockFile(bytes);
    installWorker('error');

    const result = await parseRoleFileWithWorkerFallback(file);

    expect(result).toEqual(parseRoleBytes(bytes));
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it('falls back with the retained bytes when the worker reports a parse error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const bytes = new TextEncoder().encode(JSON.stringify(role({ name: 'response-fallback' })));
    const { file, arrayBuffer } = mockFile(bytes);
    installWorker('response-error');

    const result = await parseRoleFileWithWorkerFallback(file);

    expect(result).toEqual(parseRoleBytes(bytes));
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it('keeps worker success and fallback identical for all formats with legacy metadata', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const payload = {
      ...role({ name: 'metadata-role' }),
      dr: 9,
      decoGroups: [{ id: 'metadata-group', itemIndexes: [0, 2] }]
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
    const compressed = gzip(jsonBytes);
    const formats = [
      jsonBytes,
      withTwroleHeader(compressed),
      compressed,
      new TextEncoder().encode(Buffer.from(compressed).toString('base64'))
    ];
    const expected = parseRoleBytes(jsonBytes);

    for (const bytes of formats) {
      const workerFile = mockFile(bytes);
      installWorker('success');
      const workerResult = await parseRoleFileWithWorkerFallback(workerFile.file);

      const fallbackFile = mockFile(bytes);
      vi.stubGlobal('Worker', class {
        constructor() {
          throw new Error('Worker unavailable');
        }
      });
      const fallbackResult = await parseRoleFileWithWorkerFallback(fallbackFile.file);

      expect(workerResult).toEqual(expected);
      expect(fallbackResult).toEqual(expected);
      expect(workerFile.arrayBuffer).toHaveBeenCalledTimes(1);
      expect(fallbackFile.arrayBuffer).toHaveBeenCalledTimes(1);
    }
    expect(expected.role).toMatchObject({ camp: 'third', gender: 'female' });
    expect(expected.role.groups[0]).toMatchObject({ id: 'metadata-group' });
  });

  it.each(['false', '0', '""'])('continues to reject the legacy-invalid falsy JSON payload %s', (json) => {
    expect(() => decodeRolePayload(new TextEncoder().encode(json))).toThrow('Unsupported role file');
  });

  it('round-trips exported twrole bytes through the legacy parser path', async () => {
    const blob = await createTwroleBlobWithThumb(role());
    const bytes = new Uint8Array(await blob.arrayBuffer());

    const result = parseRoleBytes(bytes);

    expect(result.role.decorations).toHaveLength(2);
    expect(result.role.headLayer).toMatchObject({ x: 3, y: 4, rotation: 45 });
    expect(result.warnings[0]).toContain('legacy or foreign role file');
  });

  it('normalizes corrupted twrole headers, clamps opacity, deduplicates invalid deco IDs, and ignores blank dr', () => {
    expect(() => decodeRolePayload(Uint8Array.of(0, 1, 0xff, 0x00, 0x11))).toThrow(Error);

    const baseRole = role({ camp: 'third', gender: 'female' });
    const payload = {
      ...baseRole,
      decorations: [
        { ...baseRole.decorations[0], id: '__head_layer__', opacity: 5 },
        { ...baseRole.decorations[0], id: 'dup', opacity: -2 },
        { ...baseRole.decorations[1], id: 'dup', opacity: 0.5 },
        { ...baseRole.decorations[1], id: '   ', opacity: 0.25 }
      ],
      dr: ''
    };
    const result = parseRoleBytes(new TextEncoder().encode(JSON.stringify(payload)));
    expect(result.role.camp).toBe('third');
    expect(result.role.gender).toBe('female');
    const ids = result.role.decorations.map((d) => d.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids).not.toContain('__head_layer__');
    expect(ids.every((id) => id.trim().length > 0)).toBe(true);
    expect(result.role.decorations.map((d) => d.opacity)).toEqual([1, 0, 0.5, 0.25]);
  });

  it('preserves object-form part scale in v1 imports when top-level partScales is omitted', () => {
    const baseRole = role();
    const payload = {
      ...baseRole,
      parts: {
        ...baseRole.parts,
        head: { f: 5, s: 1.8 }
      },
      partScales: undefined
    };
    const result = parseRoleBytes(new TextEncoder().encode(JSON.stringify(payload)));
    expect(result.role.partScales?.head).toBeCloseTo(1.8);
  });

  it('strips untrusted extra keys on parts, partFrames, and partScales in v1 imports', () => {
    const baseRole = role();
    const payload = {
      ...baseRole,
      parts: { ...baseRole.parts, extraEvil: 'x' },
      partFrames: { ...baseRole.partFrames, extraFrame: 99 },
      partScales: { ...baseRole.partScales, extraScale: 5 }
    };
    const result = parseRoleBytes(new TextEncoder().encode(JSON.stringify(payload)));
    expect(Object.keys(result.role.parts).sort()).toEqual(['cape', 'foot', 'hand', 'head']);
    expect(Object.keys(result.role.partFrames).sort()).toEqual(['cape', 'foot', 'hand', 'head']);
    expect(Object.keys(result.role.partScales).sort()).toEqual(['cape', 'foot', 'hand', 'head']);
  });

  it('safely handles non-primitive objects in code/frame/item fields and prototype keys in camp export', async () => {
    const evilObject = { toString: null, valueOf: null };
    const payload = {
      schemaVersion: 1,
      name: 'Corrupt',
      camp: 'toString',
      gender: 'male',
      parts: { head: evilObject, hand: evilObject, foot: evilObject, cape: evilObject },
      decorations: [{ id: 'd1', code: evilObject, x: 1, y: 2, scaleX: 1, scaleY: 1, rotation: 0 }],
      decoGroups: [{ id: 'g1', name: 'G', itemIds: [evilObject, 'd1'] }]
    };
    const result = parseRoleBytes(new TextEncoder().encode(JSON.stringify(payload)));
    expect(result.role.decorations).toHaveLength(1);
    expect(result.role.decorations[0].code).toBe('unknown');

    const blob = await createTwroleBlobWithThumb(role({ camp: 'toString' }));
    const decoded = decodeRolePayload(new Uint8Array(await blob.arrayBuffer())) as { data: { dr: unknown } };
    expect(typeof decoded.data.dr).toBe('number');
  });
});

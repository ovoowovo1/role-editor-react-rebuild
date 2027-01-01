import { backdropPixels, decorationsBelow } from './backdrop';
import { DEFAULT_INSERT_SETTINGS } from '../../editor/editorInsertSettings';
import { createDefaultRole } from '../../../mock/options';
import type { FillRequest } from './types';
import type { DecorationLayer } from '../../../types/role';
import { describe, expect, it } from 'vitest';
import { composite, place, sample } from './compositor';
import { visibleFlags, isExposed, verifiedDiagnostic, measure, lossless } from './qualityValidator';
import type { Verified } from './qualityValidator';
import type { Material } from './types';

describe('V5.1 transparent color', () => {
  it.each([16, 32])('checks visible RGBA on black, red, orange, white and transparent at %d', limit => {
    for (const pixel of [
      [255, 0, 0, 255],
      [255, 100, 0, 255],
      [255, 255, 255, 255]
    ]) {
      const bg = new Float32Array(pixel);
      expect(isExposed(visibleFlags(0, 0, 0, 204, limit, bg))).toBe(true);
      expect(isExposed(visibleFlags(0, 0, 0, 99, limit, bg))).toBe(true);
      expect(visibleFlags(0, 0, 0, 255, limit, bg)).toBe(0);
    }
    expect(visibleFlags(0, 0, 0, 204, limit, new Float32Array(4))).toBe(0);
    expect(visibleFlags(0, 0, 0, 204, limit, Float32Array.of(0, 0, 0, 255))).toBe(0);
    expect(visibleFlags(255, 0, 0, 45, limit)).not.toBe(0);
    expect(visibleFlags(255, 0, 0, 5, limit)).toBe(0);
    expect(visibleFlags(255, 0, 0, 0, limit)).toBe(0);
  });
  it('filters premultiplied edges without creating a dark fringe', () => {
    const m = { originX: 0, originY: 0, width: 2, height: 1, rgba: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 0) };
    const v = new Float64Array(4);
    sample(m, 0.5, 0, v);
    expect([...v]).toEqual([255, 0, 0, 127.5]);
    expect(visibleFlags(25, 14, 13, 255, 16)).not.toBe(0);
  });
  it('composites overlapping rotated semitransparent strokes over red', () => {
    const g = { x: -0.5, y: -0.5, width: 1, height: 1, step: 1, zone: Uint8Array.of(1), total: 1 };
    const pose = (r: number, a: number) =>
      place(
        {
          width: 1,
          height: 1,
          originX: -0.5,
          originY: -0.5,
          rgba: Uint8Array.of(r, 0, 0, a),
          core: { x: 0, y: 0 }
        } as Material,
        { x: 0, y: 0 },
        1,
        1,
        0.61
      );
    expect([...composite([pose(255, 255), pose(0, 204)], g)]).toEqual([51, 0, 0, 255]);
    expect([...composite([pose(255, 255), pose(0, 204), pose(0, 128)], g)]).toEqual([25, 0, 0, 255]);
  });
  it('preserves a one-sample line in the preview and rejects moving it during reduction', () => {
    const grid = { x: 0, y: 0, width: 840, height: 1, step: 1, zone: new Uint8Array(840).fill(1), total: 840 };
    const result = {
      ...measure(new Uint8Array(3360), grid, 16),
      backgroundLoss: 0,
      exposedSamples: 1,
      visibleColorSamples: 2,
      originalLayerCount: 2,
      decorations: []
    };
    const mask = new Uint8Array(840);
    mask[1] = visibleFlags(0, 0, 0, 204, 16, Float32Array.of(255, 0, 0, 255));
    mask[3] = visibleFlags(255, 0, 0, 40, 16);
    const before: Verified = { grid, result, mask };
    expect([...verifiedDiagnostic(before).cells.slice(0, 2)]).toEqual([5, 4]);
    expect(lossless(before, { grid, result, mask: mask.slice().reverse() })).toBe(false);
  });
});

it('composites visible underlays at the replacement anchor in painter order', async () => {
  const role = createDefaultRole('skydow');
  const layer = (id: string, opacity = 1) =>
    ({
      id,
      name: id,
      code: id,
      assetId: id,
      visible: true,
      x: 0,
      y: 0,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      opacity
    }) as DecorationLayer;
  role.decorations = [layer('white'), layer('old'), layer('black', 0.5), layer('red')];
  role.layerOrder = role.decorations.map(d => d.id);
  role.groups = [{ id: 'replace', name: 'replace', visible: true, members: [{ type: 'layer', id: 'old' }] }];
  const underlay = decorationsBelow(role, DEFAULT_INSERT_SETTINGS, 'replace');
  expect(underlay.map(d => d.id)).toEqual(['black', 'red']);
  const parts: FillRequest['parts'] = underlay.map((d, x) => ({
    id: d.id,
    code: d.code,
    label: d.id,
    category: 'deco',
    mockKind: 'deco',
    accent: '',
    secondary: '',
    icon: '',
    atlas: { texture: 'test', x: x * 4, y: 0, width: 4, height: 4, pivotX: 2, pivotY: 2, scale: 1 }
  }));
  const rgba = Uint8Array.from({ length: 128 }, (_, i) => (i % 4 === 3 || (i % 4 === 0 && i % 32 >= 16) ? 255 : 0));
  const bg = await backdropPixels(
    { underlay, parts, atlas: { width: 8, height: 4, rgba } },
    { x: -0.5, y: -0.5, width: 1, height: 1, step: 1, zone: Uint8Array.of(1), total: 1 },
    () => undefined
  );
  expect(Array.from(bg!)).toEqual([127.5, 0, 0, 255]);
  expect(isExposed(visibleFlags(0, 0, 0, 204, 16, bg))).toBe(true);
});

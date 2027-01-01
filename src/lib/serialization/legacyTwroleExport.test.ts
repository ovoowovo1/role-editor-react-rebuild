import { createHash } from 'node:crypto';
import { gzip, ungzip } from 'pako';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationLayer, RoleDocument } from '../../types/role';
import { buildLegacyCompactPayload, createRoleJsonBlobWithThumb, createTwroleBlobWithThumb } from './legacyTwroleExport';
import { md5Hex } from './md5';
import { normalizeImportedRole } from './roleSerializationImport';
import { captureRoleThumbnail, type RoleThumbnailCapture } from '../stage/fullRoleRenderer';

const { encodeSourcePng } = vi.hoisted(() => ({
  encodeSourcePng: vi.fn(() => 'data:image/png;base64,ZmFrZS10aHVtYg==')
}));

vi.mock('../stage/fullRoleRenderer', () => ({
  captureRoleThumbnail: vi.fn(async (_role: unknown, capture: (rendered: RoleThumbnailCapture) => unknown) =>
    capture({
      imageData: null,
      width: 256,
      height: 256,
      nonTransparentBounds: { minX: 110, minY: 120, maxX: 111, maxY: 121 },
      encodeSourcePng
    })
  )
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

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
  const groups: DecorationGroup[] = [
    {
      id: 'g1',
      name: 'Group 1',
      members: [
        { type: 'layer', id: 'a' },
        { type: 'layer', id: HEAD_LAYER_ID }
      ],
      visible: true
    }
  ];
  return {
    schemaVersion: 1,
    name: 'role',
    camp: 'royal',
    gender: 'female',
    parts: { head: 'head', hand: 'hand', foot: 'foot', cape: 'cape' },
    partFrames: { head: 2, hand: 3, foot: 4, cape: 5 },
    partScales: { head: 1.5, hand: 1.1, foot: 1.2, cape: 1.3 },
    layerOrder: ['a', HEAD_LAYER_ID, 'hidden', 'b'],
    headLayer: { x: 3, y: 4, scaleX: 1.5, scaleY: 1.5, rotation: 45, visible: true, opacity: 1 },
    decorations: [layer('a'), layer('hidden', { visible: false }), layer('b')],
    groups,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch
  };
}

describe('legacy twrole export', () => {
  it('hashes strings with MD5 for legacy thumb hashes', () => {
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
  });

  it('builds compact payload with camp/gender dr and bottom-to-top visible decos', () => {
    const payload = buildLegacyCompactPayload(role());

    expect(payload.data.dr).toBe(5);
    expect(payload.data.cr.head).toEqual({ f: 2, s: 1.5 });
    expect(payload.data.cr.cape).toEqual({ f: 5, s: 1.3 });
    expect(payload.data.cr.deco.map(item => item.c)).toEqual(['b', 'head', 'a']);
    expect(payload.data.cr.deco[1].r).toBeCloseTo(Math.PI / 4);
    expect(payload.decoGroups).toHaveLength(1);
  });

  it.each([true, false])('rebases visible group indices when HEAD visible is %s', headVisible => {
    const doc = role({ headLayer: { ...role().headLayer, visible: headVisible } });
    const payload = buildLegacyCompactPayload(doc, new Set(['g1']));
    const order = payload.data.cr.deco.map(entry => entry.c);
    if (!headVisible) order.unshift('head'); // virtual HEAD in legacy import
    expect(payload.decoGroups[0].itemIndexes.map(index => order[index]).sort()).toEqual(['a', 'head']);
    const imported = normalizeImportedRole(payload);
    const codes = new Map(imported.role.decorations.map(deco => [deco.id, deco.code]));
    codes.set(HEAD_LAYER_ID, 'head');
    expect(imported.role.groups[0].members.map(member => codes.get(member.id)).sort()).toEqual(['a', 'head']);
    expect(imported.collapsedGroupIds).toEqual(['g1']);
  });

  it('promotes a surviving singleton through nested groups without importing unrelated layers', () => {
    const doc = role({
      layerOrder: ['a', 'hidden', 'b', 'c', 'd', HEAD_LAYER_ID],
      decorations: [layer('a'), layer('hidden', { visible: false }), layer('b'), layer('c'), layer('d')],
      groups: [
        {
          id: 'leaf',
          name: 'Leaf',
          visible: true,
          members: [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'hidden' }
          ]
        },
        { id: 'middle', name: 'Middle', visible: true, members: [{ type: 'group', id: 'leaf' }] },
        {
          id: 'root',
          name: 'Root',
          visible: true,
          members: [
            { type: 'group', id: 'middle' },
            { type: 'layer', id: 'b' }
          ]
        },
        {
          id: 'other',
          name: 'Other',
          visible: true,
          members: [
            { type: 'layer', id: 'c' },
            { type: 'layer', id: 'd' }
          ]
        }
      ]
    });
    const payload = buildLegacyCompactPayload(doc, new Set(['root', 'leaf']));
    expect(payload.decoGroups.map(group => group.id)).toEqual(['root', 'other']);
    expect(payload.decoGroups[0].members).toEqual([
      { type: 'layer', id: 'a', itemIndex: 4 },
      { type: 'layer', id: 'b', itemIndex: 3 }
    ]);
    const imported = normalizeImportedRole(payload);
    const codes = new Map(imported.role.decorations.map(deco => [deco.id, deco.code]));
    expect(imported.role.groups.map(group => group.members.map(member => codes.get(member.id)))).toEqual([
      ['a', 'b'],
      ['c', 'd']
    ]);
    expect(imported.collapsedGroupIds).toEqual(['root']);
  });

  it('exports JSON with a rendered thumb and hash', async () => {
    const blob = await createRoleJsonBlobWithThumb(role());
    const payload = JSON.parse(await blob.text());

    expect(payload.hash).toBe(md5Hex(payload.thumb.dataUrl));
    expect(payload.hash).not.toBe('');
    expect(payload.thumb.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(payload.thumb.pivot).toEqual({ x: 18, y: 8 });
    expect(payload.data.cr.deco.map((item: { c: string }) => item.c)).toEqual(['b', 'head', 'a']);
  });

  it('exports twrole gzip with a rendered thumb and hash', async () => {
    const blob = await createTwroleBlobWithThumb(role());
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const payload = JSON.parse(ungzip(bytes.slice(2), { to: 'string' }) as string);

    expect(Array.from(bytes.slice(0, 2))).toEqual([0, 1]);
    expect(payload.hash).toBe(md5Hex(payload.thumb.dataUrl));
    expect(payload.thumb.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(typeof payload.thumb.pivot.x).toBe('number');
    expect(typeof payload.thumb.pivot.y).toBe('number');
  });

  it('writes the exact JSON text and legacy TWRole bytes for the same checksum', async () => {
    const doc = role({ name: '角色 🧩', groups: [] });
    const dataUrl = 'data:image/png;base64,ZmFrZS10aHVtYg==';
    const hash = createHash('md5').update(dataUrl, 'utf8').digest('hex');
    const expected = {
      ...buildLegacyCompactPayload(doc),
      hash,
      thumb: { dataUrl, pivot: { x: 18, y: 8 } }
    };
    const json = await createRoleJsonBlobWithThumb(doc);
    expect(await json.text()).toBe(JSON.stringify(expected, null, 2));
    const twrole = await createTwroleBlobWithThumb(doc);
    const bytes = Buffer.from(await twrole.arrayBuffer());
    expect(bytes).toEqual(Buffer.concat([Buffer.from([0, 1]), gzip(JSON.stringify(expected), { level: 1 })]));
  });
});

it.each([
  [
    [HEAD_LAYER_ID, 'a', 'hidden', 'b'],
    ['b', 'a', 'head']
  ],
  [
    ['a', 'hidden', 'b', HEAD_LAYER_ID],
    ['head', 'b', 'a']
  ],
  [
    ['a', 'hidden', HEAD_LAYER_ID, 'b'],
    ['b', 'head', 'a']
  ],
  [
    ['a', 'hidden', 'b'],
    ['head', 'b', 'a']
  ]
])('keeps legacy visible layer order for layerOrder %j', (layerOrder, expected) => {
  const doc = role({ layerOrder, groups: [] });
  expect(buildLegacyCompactPayload(doc).data.cr.deco.map(item => item.c)).toEqual(expected);
  expect(buildLegacyCompactPayload({ ...doc, headLayer: { ...doc.headLayer, visible: false } }).data.cr.deco.map(item => item.c)).toEqual(['b', 'a']);
});

it('encodes only the exact cropped pixels and hashes that PNG', async () => {
  const width = 5;
  const height = 4;
  const imageData = {
    width,
    height,
    data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, index) => index)
  } as ImageData;
  vi.mocked(captureRoleThumbnail).mockImplementationOnce(async (_role, capture) =>
    capture({
      width,
      height,
      imageData,
      nonTransparentBounds: { minX: 1, minY: 1, maxX: 2, maxY: 2 },
      encodeSourcePng
    })
  );
  const createImageData = vi.fn((width: number, height: number) => ({
    data: new Uint8ClampedArray(width * height * 4)
  }));
  const putImageData = vi.fn();
  const dataUrl = 'data:image/png;base64,cHJlY2lzZS1jcm9w';
  const toDataURL = vi.fn(() => dataUrl);
  const canvas = { width: 0, height: 0, getContext: () => ({ createImageData, putImageData }), toDataURL };
  vi.stubGlobal('document', { createElement: () => canvas });

  const payload = JSON.parse(await (await createRoleJsonBlobWithThumb(role())).text());
  expect(payload.thumb).toEqual({ dataUrl, pivot: { x: 1.5, y: 1 } });
  expect(payload.hash).toBe(md5Hex(dataUrl));
  expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 2);
  expect(putImageData).toHaveBeenCalledExactlyOnceWith(
    {
      data: new Uint8ClampedArray([...imageData.data.slice(24, 32), ...imageData.data.slice(44, 52)])
    },
    0,
    0
  );
  expect(toDataURL).toHaveBeenCalledExactlyOnceWith('image/png');
  expect(encodeSourcePng).not.toHaveBeenCalled();
});

it('encodes the original exactly once for an all-transparent thumb', async () => {
  vi.mocked(captureRoleThumbnail).mockImplementationOnce(async (_role, capture) =>
    capture({
      width: 256,
      height: 256,
      imageData: null,
      nonTransparentBounds: null,
      encodeSourcePng
    })
  );
  const payload = JSON.parse(await (await createRoleJsonBlobWithThumb(role())).text());
  expect(payload.thumb.pivot).toEqual({ x: 0, y: 0 });
  expect(encodeSourcePng).toHaveBeenCalledTimes(1);
});

it('omits editorView when empty and round-trips lock/solo state when present', () => {
  const doc = role();
  const group: DecorationGroup = {
    id: 'group-1',
    name: 'Group 1',
    visible: true,
    members: [
      { type: 'layer', id: doc.decorations[0].id },
      { type: 'layer', id: doc.decorations[2].id }
    ]
  };
  const withGroup: RoleDocument = { ...doc, groups: [group] };
  const emptyPayload = buildLegacyCompactPayload(withGroup);
  expect(emptyPayload.editorView).toBeUndefined();

  const targetDeco = withGroup.decorations[0];
  const payload = buildLegacyCompactPayload(withGroup, undefined, {
    soloLayerIds: new Set([targetDeco.id, HEAD_LAYER_ID]),
    soloGroupIds: new Set(['group-1']),
    lockedLayerIds: new Set([targetDeco.id]),
    lockedGroupIds: new Set(['group-1']),
    lockedReferenceImageIds: new Set(['ref-1'])
  });
  expect(payload.editorView).toEqual({
    soloItemIndices: [1],
    soloHead: true,
    soloGroupIds: ['group-1'],
    lockedItemIndices: [1],
    lockedGroupIds: ['group-1']
  });

  const imported = normalizeImportedRole(payload);
  expect(imported.layerViewState).toBeDefined();
  expect(imported.layerViewState?.soloLayerIds).toContain(HEAD_LAYER_ID);
  expect(imported.layerViewState?.soloLayerIds.length).toBe(2);
  expect(imported.layerViewState?.lockedLayerIds.length).toBe(1);
  expect(imported.layerViewState?.soloGroupIds).toEqual(['group-1']);
  expect(imported.layerViewState?.lockedGroupIds).toEqual(['group-1']);
});

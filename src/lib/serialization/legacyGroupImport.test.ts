import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import type { ImportResult } from '../../types/role';
import { applyLegacyPayloadMetadata, getLegacyCampGender } from './legacyImportMetadata';
import { normalizeImportedRole } from './roleSerializationImport';

function importResult(): ImportResult {
  return {
    role: makeRoleDocument({
      camp: 'skydow',
      gender: 'male',
      layerOrder: ['a', HEAD_LAYER_ID, 'b', 'c'],
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b'), makeDecorationLayer('c')]
    }),
    warnings: []
  };
}

describe('legacy group import metadata', () => {
  it('maps legacy dr values to camp and gender metadata', () => {
    expect(getLegacyCampGender({ dr: '8' })).toEqual({ camp: 'third', gender: 'male' });
    expect(getLegacyCampGender({ data: { dr: 14 } })).toEqual({ camp: 'civil', gender: 'female' });
    expect(getLegacyCampGender({ dr: 99 })).toBeNull();
    expect(getLegacyCampGender(null)).toBeNull();
  });

  it('applies legacy camp, gender, and root deco groups to parsed roles', () => {
    const result = applyLegacyPayloadMetadata(importResult(), {
      dr: 9,
      decoGroups: [{ id: 'g1', name: 'Root Group', collapsed: true, itemIndexes: [0, 2] }]
    });

    expect(result.role).toMatchObject({ camp: 'third', gender: 'female' });
    expect(result.role.groups).toHaveLength(1);
    expect(result.role.groups?.[0]).toMatchObject({
      id: 'g1',
      name: 'Root Group',
      members: [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: HEAD_LAYER_ID }
      ]
    });
    expect(result.collapsedGroupIds).toEqual(['g1']);
  });

  it('applies legacy groups from nested data payload locations', () => {
    const fromData = applyLegacyPayloadMetadata(importResult(), {
      data: { decoGroups: [{ id: 'data-group', itemIndexes: [1, 3] }] }
    });
    const fromConfig = applyLegacyPayloadMetadata(importResult(), {
      data: { cr: { decoGroups: [{ id: 'config-group', itemIndexes: [1, 3] }] } }
    });

    expect(fromData.role.groups?.[0]).toMatchObject({
      id: 'data-group',
      members: [
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'a' }
      ]
    });
    expect(fromConfig.role.groups?.[0]).toMatchObject({
      id: 'config-group',
      members: [
        { type: 'layer', id: 'b' },
        { type: 'layer', id: 'a' }
      ]
    });
  });

  it.each([
    ['root', (document: ImportResult['role']) => ({ ...document, dr: 9, decoGroups: [{ id: 'g', itemIndexes: [0, 2] }] })],
    [
      'data',
      (document: ImportResult['role']) => ({
        data: { ...document, dr: 9, decoGroups: [{ id: 'g', itemIndexes: [0, 2] }] }
      })
    ],
    [
      'data.cr',
      (document: ImportResult['role']) => ({
        data: { ...document, dr: 9, cr: { decoGroups: [{ id: 'g', itemIndexes: [0, 2] }] } }
      })
    ]
  ])('normalizes dr and legacy groups directly from the %s payload path', (_path, envelope) => {
    const document = importResult().role;
    const result = normalizeImportedRole(envelope(document));

    expect(result.role).toMatchObject({ camp: 'third', gender: 'female' });
    expect(result.role.groups).toHaveLength(1);
    expect(result.role.groups[0]).toMatchObject({
      id: 'g',
      members: [
        { type: 'layer', id: 'c' },
        { type: 'layer', id: HEAD_LAYER_ID }
      ]
    });
  });
});

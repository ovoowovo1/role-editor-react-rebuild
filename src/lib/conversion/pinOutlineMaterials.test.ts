import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp, partOptions } from '../../mock/options';
import {
  PIN_OUTLINE_CAMP_MATERIALS,
  PIN_OUTLINE_CURATED_LIST,
  resolvePinOutlineMaterial
} from './pinOutlineMaterials';

describe('pinOutlineMaterials', () => {
  it('ensures every curated flat-edge camp material exists in partOptions and has a valid hull', () => {
    for (const spec of PIN_OUTLINE_CURATED_LIST) {
      expect(partOptions.deco.some((opt) => opt.code === spec.code)).toBe(true);
      expect(filterPartOptionsByCamp('deco', spec.camp).some((opt) => opt.code === spec.code)).toBe(true);
      expect(filterPartOptionsByCamp('deco', 'civil').some((opt) => opt.code === spec.code)).toBe(true);
      expect(spec.flatLength).toBeGreaterThan(10);
      expect(spec.localHull.length).toBeGreaterThanOrEqual(8);
    }
  });

  it('locks player camps to their curated material regardless of civilSelectedCode', () => {
    for (const camp of ['skydow', 'royal', 'third'] as const) {
      const options = filterPartOptionsByCamp('deco', camp);
      const resolved = resolvePinOutlineMaterial(camp, 'third_deco_40', options);
      expect(resolved).not.toBeNull();
      expect(resolved?.isCivil).toBe(false);
      expect(resolved?.spec.code).toBe(PIN_OUTLINE_CAMP_MATERIALS[camp].code);
      expect(resolved?.option.code).toBe(PIN_OUTLINE_CAMP_MATERIALS[camp].code);
    }
  });

  it('allows civil camp to select any single curated material', () => {
    const civilOptions = filterPartOptionsByCamp('deco', 'civil');
    for (const spec of PIN_OUTLINE_CURATED_LIST) {
      const resolved = resolvePinOutlineMaterial('civil', spec.code, civilOptions);
      expect(resolved).not.toBeNull();
      expect(resolved?.isCivil).toBe(true);
      expect(resolved?.spec.code).toBe(spec.code);
      expect(resolved?.option.code).toBe(spec.code);
    }
  });
});

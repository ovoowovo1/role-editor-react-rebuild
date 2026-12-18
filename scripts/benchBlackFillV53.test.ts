import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../src/mock/options';
import { repairBlackFill, solveBlackFill } from '../src/lib/conversion/black-fill-v2/solver';
import type { BlackFillV2Result } from '../src/lib/conversion/black-fill-v2/types';
import { decodePngFile } from '../src/test/blackFillAudit';
import { fillCases } from '../src/test/blackFillFixtures';
import type { DecorationLayer } from '../src/types/role';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'third');

const underlayPart = parts.find((part) => part.code.includes('deco')) ?? parts[0];
const underlay: DecorationLayer[] = [
  {
    id: 'bench-underlay-1',
    assetId: underlayPart.id,
    code: underlayPart.code,
    name: 'Bench Underlay',
    x: 0,
    y: 0,
    scaleX: 1.5,
    scaleY: 1.5,
    rotation: 0,
    visible: true,
    opacity: 1
  }
];

async function runCase(label: string, withUnderlay: boolean) {
  const start = performance.now();
  const req = {
    draft: fillCases.contrast,
    atlas,
    parts,
    underlay: withUnderlay ? underlay : undefined,
    options: {
      blackThreshold: 16,
      targetCoverage: 0.99,
      preferredLayerCount: 40,
      positionRange: 60,
      passes: Infinity
    }
  };
  const searchResult = await solveBlackFill(req, {
    stop: () => performance.now() - start >= 20000
  });
  const repaired =
    searchResult &&
    (searchResult.leakSamples > 0 ||
      (searchResult.visibleColorSamples ?? 0) > 0 ||
      searchResult.exposedSamples > 0)
      ? await repairBlackFill(req, searchResult.decorations, {
          stop: () => performance.now() - start >= 25000
        })
      : null;
  const result =
    repaired &&
    searchResult &&
    repaired.coveredRatio >= searchResult.coveredRatio &&
    (repaired.visibleColorSamples ?? repaired.leakSamples) <
      (searchResult.visibleColorSamples ?? searchResult.leakSamples)
      ? repaired
      : searchResult;
  const elapsedMs = Math.round(performance.now() - start);
  const heapMB = Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 10) / 10;
  console.log(
    '[V5.3-BENCH]',
    JSON.stringify({
      label,
      layers: result?.decorations.length ?? 0,
      coveredPct: result ? Math.round(result.coveredRatio * 1000) / 10 : 0,
      leakSamples: result?.leakSamples ?? -1,
      visibleColorSamples: result?.visibleColorSamples ?? -1,
      exposedSamples: result?.exposedSamples ?? -1,
      elapsedMs,
      heapMB
    })
  );
  return result;
}

describe('V5.3 benchmark', () => {
  it('measures plain case', { timeout: 120000 }, async () => {
    const plain = await runCase('plain', false);
    expect(plain?.coveredRatio ?? 0).toBeGreaterThan(0.8);
  });
  it('measures underlay case', { timeout: 120000 }, async () => {
    const withUnderlay = await runCase('underlay', true);
    expect(withUnderlay?.coveredRatio ?? 0).toBeGreaterThan(0.8);
  });
});

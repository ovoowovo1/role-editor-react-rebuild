import { describe, expect, it } from 'vitest';
import { filterPartOptionsByCamp } from '../../../mock/options';
import { decodePngFile } from '../../../test/blackFillAudit';
import { solveBlackFill } from './solver';

describe('user case budget 500 (5 min)', () => {
  it.skip('runs user case for up to 5 minutes', async () => {
    const draft = {
      activeZone: 'target' as const,
      target: {
        pins: [
          [-3.9, -18.03],
          [-10.71, -14.85],
          [-16.26, -7.49],
          [-17.62, -1.76],
          [-17.26, 3.42],
          [-16.26, 7.42],
          [-13.9, 10.97],
          [-11.71, 12.79],
          [-8.53, 15.6],
          [-5.62, 17.06],
          [-3.71, 17.79],
          [4.92, 1.06]
        ].map(([x, y], i) => ({ id: `t${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dump: {
        pins: [
          [-6.08, -0.76],
          [0.01, -0.94],
          [-2.17, 4.42]
        ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
        edgesByPinId: {},
        selectedPinId: null,
        selectedEdgePinId: null
      },
      dumps: [
        {
          pins: [
            [-6.08, -0.76],
            [0.01, -0.94],
            [-2.17, 4.42]
          ].map(([x, y], i) => ({ id: `d${i}`, x, y })),
          edgesByPinId: {},
          selectedPinId: null,
          selectedEdgePinId: null
        }
      ]
    };
    const start = Date.now();
    let lastKey = '';
    const res = await solveBlackFill(
      {
        draft,
        atlas: decodePngFile('public/assets/gaf/decorations.png'),
        parts: filterPartOptionsByCamp('deco', 'third'),
        options: {
          blackThreshold: 4,
          targetCoverage: 0.99,
          preferredLayerCount: 500,
          positionRange: 60,
          passes: Infinity
        }
      },
      {
        stop: () => Date.now() - start > 300000,
        onProgress: p => {
          if (p.best) {
            const key = `${p.best.decorations.length}-${p.best.coveredRatio.toFixed(4)}-${p.best.leakSamples}`;
            if (key !== lastKey) {
              lastKey = key;
              const sec = Math.round((Date.now() - start) / 1000);
              console.log(
                `[${sec}s] phase=${p.phase} pass=${p.pass} layers=${p.best.decorations.length} cov=${(p.best.coveredRatio * 100).toFixed(2)}% leaks=${p.best.leakSamples}`
              );
            }
          }
        }
      }
    );
    console.log(
      'FINAL_5MIN:',
      JSON.stringify({
        layerCount: res?.decorations.length,
        coveredRatio: res?.coveredRatio,
        leakSamples: res?.leakSamples,
        spillSamples: res?.spillSamples
      })
    );
    expect(res).toBeTruthy();
  }, 330000);
});

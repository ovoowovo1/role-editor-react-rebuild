import { describe, expect, it } from 'vitest';
import { compressionStages } from './whiteCompression';

describe('white compression', () => {
  for (const royal of [false, true]) {
    it((royal ? 'royal' : 'third') + ' reaches the requested budget before fine tuning', () => {
      for (const [start, budget] of [
        [2048, 500],
        [999, 500],
        [501, 500],
        [687, 320]
      ]) {
        const stages = compressionStages(start, budget, royal, start < 1000);
        let count = start;
        for (const [i, [goal, iterations]] of stages.entries()) {
          expect(goal).toBeLessThanOrEqual(count);
          expect(goal).toBeGreaterThanOrEqual(budget);
          if (goal < count) {
            expect(iterations % 8).toBe(0);
            expect(stages[i + 1][0]).toBe(goal);
          }
          count = goal;
        }
        expect(stages.slice(-2).map(s => s[0])).toEqual([budget, budget]);
      }
    });
  }
});

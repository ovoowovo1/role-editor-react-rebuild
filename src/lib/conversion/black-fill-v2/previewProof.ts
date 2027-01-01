import { detectLines } from './lineRepair';
import type { Verified } from './qualityValidator';
import { noExtraArtifacts, visibleCount } from './qualityValidator';
import type { BlackFillV2Result } from './types';

// Internal worker protocol only. Keep full resolution buffers out of the UI.
export interface PreviewProof {
  samples: number;
  flags: Uint8Array;
  lines: Uint32Array;
}

export function previewProof({ grid, mask, result }: Verified): PreviewProof {
  const lines = detectLines(mask, grid);
  result.lineCount = lines.length;
  result.lineLength = lines.reduce((sum, line) => sum + line.length, 0);
  const flags = new Uint8Array(Math.ceil(mask.length / 2));
  for (let i = 0; i < mask.length; i++) flags[i >> 1] |= (mask[i] & 15) << ((i & 1) * 4);
  return { samples: mask.length, flags, lines: Uint32Array.from(lines.flatMap(l => l.cells)) };
}

// Both workers can publish at different times. Compare with the last displayed
// layout, even if a candidate was computed from an older seed.
export class PreviewGate {
  private previous?: { result: BlackFillV2Result; proof: PreviewProof };
  private cleared = new Set<number>();
  constructor(private readonly cap: number) {}
  publish(result: BlackFillV2Result, proof?: PreviewProof) {
    if (!proof || result.lineLength === undefined || result.spillSamples || result.decorations.length > this.cap) return false;
    const old = this.previous;
    if (old) {
      const a = old.result;
      const fewer = result.decorations.length < a.decorations.length;
      if (
        old.proof.samples !== proof.samples ||
        !noExtraArtifacts(a, result) ||
        result.coveredRatio < a.coveredRatio ||
        visibleCount(result) > visibleCount(a) ||
        result.lineLength > a.lineLength! ||
        proof.lines.some(i => this.cleared.has(i))
      )
        return false;
      if (fewer) {
        for (let i = 0; i < proof.flags.length; i++) {
          const x = old.proof.flags[i],
            y = proof.flags[i];
          // In both nibbles, protect existing black and disallow new artifacts.
          if ((x ^ y) & ((x & 0x11) | (y & 0xee))) return false;
        }
      } else if (
        result.coveredRatio === a.coveredRatio &&
        visibleCount(result) === visibleCount(a) &&
        result.lineLength === a.lineLength &&
        result.exposedSamples === a.exposedSamples &&
        result.leakSamples === a.leakSamples
      )
        return false;
      const next = new Set(proof.lines);
      for (const i of old.proof.lines) if (!next.has(i)) this.cleared.add(i);
    }
    this.previous = { result, proof };
    return true;
  }
}

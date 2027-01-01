import { performance } from 'node:perf_hooks';

export interface BenchSummary {
  median: number;
  p95: number;
  min: number;
  max: number;
  samples: number[];
}

export interface BenchComparison {
  baselineMedian: number;
  candidateMedian: number;
  deltaMs: number;
  ratio: number;
}

export function percentile(values: readonly number[], rank = 0.95): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1));
  return sorted[index];
}

export function summarize(samples: readonly number[]): BenchSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (rank: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1))];
  return {
    median: at(0.5),
    p95: at(0.95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    samples: [...samples]
  };
}

export function measure(fn: () => void, options: { warmup?: number; runs?: number; iterations?: number } = {}): BenchSummary {
  const warmup = options.warmup ?? 1;
  const runs = options.runs ?? 5;
  const iterations = options.iterations ?? 30;
  for (let w = 0; w < warmup; w += 1) {
    for (let i = 0; i < iterations; i += 1) fn();
  }
  const samples: number[] = [];
  for (let r = 0; r < runs; r += 1) {
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      fn();
      samples.push(performance.now() - start);
    }
  }
  return summarize(samples);
}

export function compare(baseline: BenchSummary, candidate: BenchSummary): BenchComparison {
  const deltaMs = candidate.median - baseline.median;
  return {
    baselineMedian: baseline.median,
    candidateMedian: candidate.median,
    deltaMs,
    ratio: baseline.median > 0 ? candidate.median / baseline.median : 1
  };
}

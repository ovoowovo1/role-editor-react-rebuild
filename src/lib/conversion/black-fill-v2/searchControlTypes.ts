import type { BudgetEvent } from './budgetRepair';
import type { Screening } from './guardedNeighborhood';
import type { NeighborhoodEvent } from './neighborhood';
import type { Ranker } from './occlusionGraph';
import type { Verified } from './qualityValidator';
import type { BlackFillV2Progress } from './types';

export interface SearchControl {
  onBudgetTrial?: (event: BudgetEvent) => void;
  onVerified?: (v: Verified) => void;
  /** Opt-in repair experiment. No editor default changes. */
  neighborhood?: {
    guarded?: boolean;
    onScreen?: (reason: Screening) => void;
    onTrial?: (event: NeighborhoodEvent) => void;
  };
  repairRounds?: number;
  experimentalLines?: boolean;
  /** Offline comparison only. Not exposed by the worker protocol. */
  baselineV2?: boolean;
  /** Isolated ablations for the offline benchmark. */
  graphOnly?: boolean;
  disableModel?: boolean;
  ranker?: Ranker;
  variant?: 'v3' | 'prior' | 'global' | 'full';
  signal?: AbortSignal;
  onProgress?: (p: BlackFillV2Progress) => void;
  stop?: () => boolean;
  offset?: number;
  stride?: number;
}

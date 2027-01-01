import type { Material } from './types';

export interface RebuildContext {
  pool: Material[];
  white: boolean;
  threshold: number;
}

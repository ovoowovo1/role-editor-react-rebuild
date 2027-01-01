import type { Container } from 'pixi.js';
import type { createDecoSelectionGlowFilter } from '../../lib/stage/decoSelectionFilter';
import type { DecorationLayer } from '../../types/role';

export interface DecoDisplayRecord {
  container: Container;
  displayKey: string;
  transformKey: string;
  appliedDecoration?: DecorationLayer;
}

export interface PeerGlowGroup {
  color: number;
  root: Container;
  filter: ReturnType<typeof createDecoSelectionGlowFilter>;
  visuals: Map<string, { key: string; visual: Container }>;
}

export interface PeerGlowLayerHandle {
  root: Container;
  byId: Map<string, Container[]>;
  groups: Map<string, PeerGlowGroup>;
}

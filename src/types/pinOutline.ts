export type PinEdgeMode = 'line' | 'curve' | 'formula';

export type PinOutlinePrecision = 'coarse' | 'balanced' | 'fine';

export type PinOutlineInteractionMode = 'add' | 'edit' | 'off';

export interface PinPoint {
  id: string;
  x: number;
  y: number;
}

export interface PinEdgeConfig {
  mode: PinEdgeMode;
  /** Quadratic Bezier control point in disguiseRoot local coordinates (mode === 'curve'). */
  controlX?: number;
  controlY?: number;
  /** Local-chord math formula f(t) where t in [0, 1] and f(t) is normal offset (mode === 'formula'). */
  formula?: string;
}

export interface PinOutlineDraft {
  /** Ordered pins forming a closed loop (edge i connects pins[i] -> pins[(i + 1) % pins.length]). */
  pins: PinPoint[];
  /** Edge configs keyed by source pin id (`pins[i].id`). Missing entries default to `{ mode: 'line' }`. */
  edgesByPinId: Record<string, PinEdgeConfig>;
  selectedPinId: string | null;
  selectedEdgePinId: string | null;
}

export interface PinOutlineDraftChangeOptions {
  recordHistory?: boolean;
}

export const EMPTY_PIN_OUTLINE_DRAFT: PinOutlineDraft = {
  pins: [],
  edgesByPinId: {},
  selectedPinId: null,
  selectedEdgePinId: null
};

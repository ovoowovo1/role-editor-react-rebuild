import type { Shape } from './types';
import { hasNarrowWhitePocket, isNearCentralWhitePocket, shouldUseTightThirdSeed } from './whiteFillPocket';

export * from './whiteBlockBuilders';
export * from './whiteFillPocket';
export * from './whitePinwheelCascade';
export * from './whiteSinkMask';

export function isTightAngularThirdPocket(shape: Shape, threshold: number, concentrateCyan: boolean) {
  return shouldUseTightThirdSeed(shape, threshold, concentrateCyan) && isNearCentralWhitePocket(shape) && hasNarrowWhitePocket(shape, 1.5);
}

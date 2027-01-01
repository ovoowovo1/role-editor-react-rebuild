import type { Shape } from './types';
import { shouldUseTightThirdSeed, isNearCentralWhitePocket, hasNarrowWhitePocket } from './whiteFillPocket';

export * from './whiteFillPocket';
export * from './whiteSinkMask';
export * from './whiteBlockBuilders';
export * from './whitePinwheelCascade';

export function isTightAngularThirdPocket(shape: Shape, threshold: number, concentrateCyan: boolean) {
  return shouldUseTightThirdSeed(shape, threshold, concentrateCyan) &&
    isNearCentralWhitePocket(shape) && hasNarrowWhitePocket(shape, 1.5);
}

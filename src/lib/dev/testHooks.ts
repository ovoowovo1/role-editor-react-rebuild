import type { BaseTexture } from 'pixi.js';
import type { StageSceneState } from '../../components/character-stage/types';
import type { CollabSessionEngine } from '../collab/collabSession';
import type { RoleDocument } from '../../types/role';

export interface TwroleTestHooks {
  onStageSceneBuilt?(scene: StageSceneState, buildRole: RoleDocument): void;
  onStageRender?(): void;
  onStageTextureObserved?(url: string, baseTexture: BaseTexture): void;
  onLayerListRender?(): void;
  onCollabEngineCreated?(engine: CollabSessionEngine): void;
  forceLegacyCollab?: boolean;
  onRemoteDragApplied?(): void;
  immediateRemoteDrag?: boolean;
}

declare global {
  interface Window {
    __TWROLE_TEST_HOOKS__?: TwroleTestHooks;
  }
}

export function getDevTestHooks(): TwroleTestHooks | undefined {
  if (!import.meta.env.DEV) return undefined;
  return typeof window !== 'undefined' ? window.__TWROLE_TEST_HOOKS__ : undefined;
}

import type { Application } from 'pixi.js';
import { type MutableRefObject, useEffect } from 'react';
import type { PeerMotionSource, RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { syncPeerGlows } from './peerSelectionGlow';
import { syncRemoteDrags } from './remoteDrag';
import { requestStageRender } from './stageApplicationLifecycle';
import type { DragState, StageSceneState } from './types';

export function useStagePresenceSync({
  appRef,
  sceneRef,
  dragRef,
  peersRef,
  role,
  selectedIds,
  stageScale,
  facingQuarterTurns,
  sceneVersion,
  motion,
  remotePeers
}: {
  appRef: MutableRefObject<Application | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  dragRef: MutableRefObject<DragState | null>;
  peersRef: MutableRefObject<readonly RemotePeerPresence[]>;
  role: RoleDocument;
  selectedIds: string[];
  stageScale: number;
  facingQuarterTurns: number;
  sceneVersion: number;
  motion?: PeerMotionSource;
  remotePeers: readonly RemotePeerPresence[];
}): void {
  useEffect(() => {
    void [facingQuarterTurns, remotePeers, sceneVersion, stageScale];
    const scene = sceneRef.current;
    if (!scene) return;
    syncRemoteDrags(scene, role, peersRef.current, dragRef.current, false, motion?.localTransformIds);
    syncPeerGlows(scene, peersRef.current, selectedIds);
    scene.peerCursors?.update(peersRef.current);
    requestStageRender(appRef.current);
  }, [appRef, dragRef, facingQuarterTurns, motion, peersRef, remotePeers, role, sceneRef, sceneVersion, selectedIds, stageScale]);
}

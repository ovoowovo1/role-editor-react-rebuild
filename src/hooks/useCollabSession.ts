import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { t } from '../i18n';
import type { CollabSessionEngine } from '../lib/collab/collabSession';
import { loadCollabRuntime } from '../lib/collab/loadCollabRuntime';
import type {
  CollabCursorPoint,
  CollabPeerProfile,
  CollabRoomState,
  CollabTransportMode,
  CreateRoomOptions,
  DragPreview,
  JoinRoomOptions,
  PeerMotionSource,
  RemotePeerPresence,
  RoleCollabBridge
} from '../types/collab';
import type { RoleDocument } from '../types/role';
import {
  COLLAB_PEER_COLORS,
  buildCollabShareUrl,
  loadStoredProfile,
  parseRoomInput,
  readInitialRoomParams,
  saveStoredProfile,
  syncRoomQueryUrl
} from './collabProfileStorage';
import { useCollabHistoryBridge } from './useCollabHistoryBridge';
import { useCollabPageLifecycle } from './useCollabPageLifecycle';
import { useStableController } from './useStableController';

export { COLLAB_PEER_COLORS, buildCollabShareUrl, parseRoomInput };

export interface UseCollabSessionOptions {
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  selectedIds: readonly string[];
  clearHistory(): void;
  setStatus(message: string): void;
  bridgeRef: MutableRefObject<RoleCollabBridge | null>;
}

export function useCollabSession(options: UseCollabSessionOptions) {
  const { setRoleDirect, selectedIds, bridgeRef } = options;
  const [state, setState] = useState<CollabRoomState>(() => ({
    status: 'disconnected',
    roomId: null,
    transportMode: 'websocket',
    hasPassword: false,
    errorMessage: null,
    profile: loadStoredProfile()
  }));
  const [motion] = useState<PeerMotionSource>(() => ({ current: [] }));
  const [layerPeers, setLayerPeers] = useState<RemotePeerPresence[]>([]);
  const [remotePeers, setRemotePeers] = useState<RemotePeerPresence[]>([]);
  const [departure, setDeparture] = useState<string[]>([]);
  const previousPeers = useRef<RemotePeerPresence[]>([]);

  useEffect(() => {
    if (state.status !== 'connected') {
      previousPeers.current = [];
      setDeparture(current => (current.length ? [] : current));
      return;
    }
    const online = new Set(remotePeers.map(peer => peer.clientId));
    const left = previousPeers.current.filter(peer => !online.has(peer.clientId));
    previousPeers.current = remotePeers;
    if (left.length) setDeparture(names => [...names, ...left.map(peer => peer.name)]);
  }, [remotePeers, state.status]);

  useEffect(() => {
    if (!departure.length) return;
    const timer = window.setTimeout(() => setDeparture([]), 4500);
    return () => window.clearTimeout(timer);
  }, [departure]);

  const engineRef = useRef<CollabSessionEngine | null>(null);
  const profileRef = useRef<CollabPeerProfile>(state.profile);
  const selectedIdsRef = useRef<readonly string[]>(selectedIds);
  const previousRole = useRef<RoleDocument | null>(null);

  useLayoutEffect(() => {
    profileRef.current = state.profile;
    selectedIdsRef.current = selectedIds;
  }, [state.profile, selectedIds]);

  const bridge = useCollabHistoryBridge(bridgeRef, engineRef, motion, setRoleDirect);

  useEffect(() => {
    engineRef.current?.setLocalSelection(selectedIds);
  }, [selectedIds]);

  const roomAttempt = useRef(0);
  const mounted = useRef(true);

  const actions = useStableController({ ...options, state, bridge }, get => {
    const isCurrentAttempt = (attempt: number) => mounted.current && attempt === roomAttempt.current;

    const teardownEngine = () => {
      get().bridge.finishTransformPreview(false);
      if (engineRef.current) {
        engineRef.current.destroy();
        engineRef.current = null;
      }
      motion.current = [];
      setLayerPeers([]);
      setRemotePeers([]);
    };

    const connectEngine = async (
      connectOptions: {
        roomId: string;
        transportMode: CollabTransportMode;
        authToken?: string;
        password?: string;
        hasPassword?: boolean;
        fallbackRole?: RoleDocument;
      },
      attempt = ++roomAttempt.current
    ) => {
      teardownEngine();
      const { roleRef, clearHistory, setStatus } = get();
      previousRole.current = roleRef.current;
      clearHistory();
      setState(prev => ({
        ...prev,
        status: 'connecting',
        roomId: connectOptions.roomId,
        transportMode: connectOptions.transportMode,
        hasPassword: Boolean(connectOptions.hasPassword),
        errorMessage: null
      }));
      syncRoomQueryUrl(connectOptions.roomId, connectOptions.transportMode);

      let CollabSessionEngineCtor: Awaited<ReturnType<typeof loadCollabRuntime>>['CollabSessionEngine'];
      try {
        ({ CollabSessionEngine: CollabSessionEngineCtor } = await loadCollabRuntime());
      } catch (error) {
        if (!isCurrentAttempt(attempt)) return false;
        const message = error instanceof Error && error.message ? error.message : t('collab.errorRuntimeLoadFailed');
        setState(prev => ({ ...prev, status: 'error', errorMessage: message }));
        setStatus(message);
        return false;
      }
      if (!isCurrentAttempt(attempt)) return false;
      const engine = new CollabSessionEngineCtor({
        roomId: connectOptions.roomId,
        transportMode: connectOptions.transportMode,
        profile: profileRef.current,
        authToken: connectOptions.authToken,
        password: connectOptions.password,
        fallbackRole: connectOptions.fallbackRole,
        callbacks: {
          onRecoveryFailure: () => get().setStatus(t('collab.recoveryFailed')),
          onStatusChange: (status, errorMessage = null, hasPassword) => {
            const latest = get();
            setState(prev => ({
              ...prev,
              status,
              errorMessage: errorMessage ?? null,
              ...(hasPassword !== undefined ? { hasPassword } : {})
            }));
            if (status === 'auth-required' && previousRole.current) {
              latest.bridge.resetTransformPreview();
              latest.setRoleDirect(previousRole.current);
              latest.clearHistory();
            }
            if (status === 'connected') {
              latest.setStatus(t('collab.statusConnected', { roomId: connectOptions.roomId }));
            } else if (status === 'reconnecting') {
              latest.bridge.clearTransformPreviewPacket();
              latest.setStatus(t('collab.statusReconnecting'));
            } else if (status === 'auth-required') {
              latest.setStatus(t('collab.statusPasswordRequired'));
            } else if (status === 'error' && errorMessage) {
              latest.setStatus(errorMessage);
            }
          },
          onRemoteRoleChange: (nextRole, replaced) => get().bridge.rebaseTransformPreview(nextRole, replaced),
          onMotion(peers, dragging) {
            motion.current = peers;
            motion.draw?.(dragging);
          },
          onPeersChange: peers => {
            motion.current = peers;
            setLayerPeers(previous =>
              previous.length === peers.length &&
              peers.every((peer, i) => {
                const old = previous[i];
                return peer.clientId === old.clientId && peer.name === old.name && peer.color === old.color && peer.selectedIds === old.selectedIds;
              })
                ? previous
                : peers
            );
            setRemotePeers(peers);
          }
        }
      });

      engineRef.current = engine;
      engine.setLocalSelection(selectedIdsRef.current);
      return true;
    };

    return {
      isCurrentAttempt,
      teardownEngine,
      connectEngine,
      captureFileScope() {
        const attempt = roomAttempt.current;
        const engine = engineRef.current;
        const editable = engine?.canEdit();
        return () => isCurrentAttempt(attempt) && engineRef.current === engine && engine?.canEdit() === editable;
      },
      canRecover() {
        const engine = engineRef.current;
        return !!engine && engine.canEdit() && engine.isSynced() && !get().bridge.hasActiveTransform();
      },
      async createRoom(createOptions: CreateRoomOptions = {}) {
        const attempt = ++roomAttempt.current;
        const transportMode: CollabTransportMode = createOptions.transportMode ?? 'websocket';
        teardownEngine();
        setState(prev => ({
          ...prev,
          status: 'connecting',
          roomId: null,
          hasPassword: false,
          errorMessage: null
        }));
        try {
          const { createCollabRoomOnServer } = await loadCollabRuntime();
          if (!isCurrentAttempt(attempt)) return null;
          const created = await createCollabRoomOnServer(get().roleRef.current, {
            password: createOptions.password,
            transportMode
          });
          if (!isCurrentAttempt(attempt)) return null;
          const connected = await connectEngine(
            {
              roomId: created.roomId,
              transportMode,
              authToken: created.authToken,
              password: transportMode === 'local' ? createOptions.password : undefined,
              hasPassword: created.hasPassword,
              fallbackRole: get().roleRef.current
            },
            attempt
          );
          return connected ? created.roomId : null;
        } catch (error) {
          if (!isCurrentAttempt(attempt)) return null;
          const message = error instanceof Error ? error.message : String(error);
          setState(prev => ({ ...prev, status: 'error', errorMessage: message }));
          get().setStatus(message);
          return null;
        }
      },
      async joinRoom(joinOptions: JoinRoomOptions) {
        const parsed = parseRoomInput(joinOptions.roomId);
        if (!parsed.roomId) return;
        const transportMode = joinOptions.transportMode ?? parsed.transportMode ?? 'websocket';
        await connectEngine({
          roomId: parsed.roomId,
          transportMode,
          password: joinOptions.password
        });
      },
      async submitPassword(password: string): Promise<boolean> {
        const engine = engineRef.current;
        if (!engine) return false;
        return engine.submitPassword(password);
      },
      leaveRoom() {
        roomAttempt.current += 1;
        teardownEngine();
        const { state: st, setRoleDirect: setRole, clearHistory, setStatus } = get();
        if (st.hasPassword && previousRole.current) setRole(previousRole.current);
        previousRole.current = null;
        clearHistory();
        syncRoomQueryUrl(null, 'websocket');
        setState(prev => ({
          ...prev,
          status: 'disconnected',
          roomId: null,
          hasPassword: false,
          errorMessage: null
        }));
        setStatus(t('collab.statusLeft'));
      },
      updateProfile(next: Partial<CollabPeerProfile>) {
        const prev = profileRef.current;
        const merged: CollabPeerProfile = {
          name: (next.name ?? prev.name).trim().slice(0, 24) || prev.name,
          color: next.color ?? prev.color
        };
        profileRef.current = merged;
        saveStoredProfile(merged);
        engineRef.current?.setLocalProfile(merged);
        setState(current => ({ ...current, profile: merged }));
      },
      updateDragPreview(preview: DragPreview | null, cursor?: CollabCursorPoint | null) {
        engineRef.current?.setLocalDragPreview(preview, cursor);
        if (!preview && motion.current.some(peer => peer.dragPreview)) motion.draw?.(true);
      },
      updateCursor(point: CollabCursorPoint | null) {
        engineRef.current?.setLocalCursor(point);
      },
      async copyShareLink(): Promise<boolean> {
        const { state: st, setStatus } = get();
        if (!st.roomId) return false;
        const url = buildCollabShareUrl(st.roomId, st.transportMode);
        try {
          await navigator.clipboard.writeText(url);
          setStatus(t('collab.statusCopiedLink'));
          return true;
        } catch {
          setStatus(url);
          return false;
        }
      }
    };
  });

  useCollabPageLifecycle(engineRef, roomAttempt, mounted, actions.teardownEngine);

  useEffect(() => {
    const initial = readInitialRoomParams();
    if (!initial) return;
    const attempt = roomAttempt.current;
    queueMicrotask(() => {
      if (!actions.isCurrentAttempt(attempt)) return;
      void actions.connectEngine({ roomId: initial.roomId, transportMode: initial.transportMode });
    });
  }, [actions]);

  const remotePeersByLayerId = useMemo(() => {
    const map = new Map<string, RemotePeerPresence[]>();
    for (const peer of layerPeers) {
      for (const layerId of peer.selectedIds) {
        const list = map.get(layerId);
        if (list) list.push(peer);
        else map.set(layerId, [peer]);
      }
    }
    return map;
  }, [layerPeers]);

  return {
    motion,
    state,
    remotePeers,
    remotePeersByLayerId,
    departureNotice: departure.map(name => t('collab.peerLeft', { name })).join(' · '),
    canRecover: actions.canRecover,
    captureFileScope: actions.captureFileScope,
    createRoom: actions.createRoom,
    joinRoom: actions.joinRoom,
    submitPassword: actions.submitPassword,
    leaveRoom: actions.leaveRoom,
    updateProfile: actions.updateProfile,
    updateDragPreview: actions.updateDragPreview,
    updateCursor: actions.updateCursor,
    copyShareLink: actions.copyShareLink
  };
}

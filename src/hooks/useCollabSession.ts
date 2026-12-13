import { applyTransformDraft, createTransformDraft, nextTransformPreview, type TransformDraft } from '../lib/editor/transformPreviewDraft';
import { captureDecorationTransforms } from '../lib/editor/editorTransformUtils';
import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import type { PeerMotionSource } from '../types/collab';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { t } from '../i18n';
import { loadCollabRuntime } from '../lib/collab/loadCollabRuntime';
import type { CollabSessionEngine } from '../lib/collab/collabSession';
import type {
  CollabCursorPoint,
  DragPreview,
  CollabPeerProfile,
  CollabRoomState,
  CollabTransportMode,
  CreateRoomOptions,
  JoinRoomOptions,
  RemotePeerPresence,
  RoleCollabBridge
} from '../types/collab';
import type { RoleDocument } from '../types/role';

const PROFILE_STORAGE_KEY = 'tw-role-collab-profile-v1';
export const COLLAB_PEER_COLORS = [
  '#f43f5e',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#06b6d4',
  '#3b82f6',
  '#a855f7',
  '#ec4899'
] as const;

function randomProfile(): CollabPeerProfile {
  const num = Math.floor(1000 + Math.random() * 9000);
  const color = COLLAB_PEER_COLORS[Math.floor(Math.random() * COLLAB_PEER_COLORS.length)];
  return { name: `Guest-${num}`, color };
}

function loadStoredProfile(): CollabPeerProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return randomProfile();
    const parsed = JSON.parse(raw) as Partial<CollabPeerProfile>;
    if (typeof parsed.name === 'string' && parsed.name.trim() && typeof parsed.color === 'string') {
      return { name: parsed.name.trim().slice(0, 24), color: parsed.color };
    }
  } catch {
    // Ignore storage errors.
  }
  return randomProfile();
}

function saveStoredProfile(profile: CollabPeerProfile): void {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore storage errors.
  }
}

export function parseRoomInput(input: string): { roomId: string; transportMode?: CollabTransportMode } {
  const trimmed = input.trim();
  if (!trimmed) return { roomId: '' };
  try {
    if (trimmed.includes('://') || trimmed.includes('?')) {
      const url = new URL(trimmed, window.location.origin);
      const room = url.searchParams.get('room')?.trim() ?? '';
      const transport = url.searchParams.get('transport') === 'local' ? 'local' : undefined;
      if (room) return { roomId: room, transportMode: transport };
    }
  } catch {
    // Treat as raw room ID
  }
  return { roomId: trimmed };
}

function readInitialRoomParams(): { roomId: string; transportMode: CollabTransportMode } | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const roomId = params.get('room')?.trim();
  if (!roomId) return null;
  const transportMode: CollabTransportMode = params.get('transport') === 'local' ? 'local' : 'websocket';
  return { roomId, transportMode };
}

function syncRoomQueryUrl(roomId: string | null, transportMode: CollabTransportMode): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (roomId) {
    url.searchParams.set('room', roomId);
    if (transportMode === 'local') url.searchParams.set('transport', 'local');
    else url.searchParams.delete('transport');
  } else {
    url.searchParams.delete('room');
    url.searchParams.delete('transport');
  }
  window.history.replaceState(null, '', url.toString());
}

export function buildCollabShareUrl(roomId: string, transportMode: CollabTransportMode): string {
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomId);
  if (transportMode === 'local') url.searchParams.set('transport', 'local');
  else url.searchParams.delete('transport');
  return url.toString();
}

export interface UseCollabSessionOptions {
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  selectedIds: readonly string[];
  clearHistory(): void;
  setStatus(message: string): void;
  bridgeRef: MutableRefObject<RoleCollabBridge | null>;
}

export function useCollabSession({
  roleRef,
  setRoleDirect,
  selectedIds,
  clearHistory,
  setStatus,
  bridgeRef
}: UseCollabSessionOptions) {
  const [state, setState] = useState<CollabRoomState>(() => ({
    status: 'disconnected',
    roomId: null,
    transportMode: 'websocket',
    hasPassword: false,
    errorMessage: null,
    profile: loadStoredProfile()
  }));
  const motion = useMemo<PeerMotionSource>(() => ({ current: [] }), []);
  const [layerPeers, setLayerPeers] = useState<RemotePeerPresence[]>([]);
  const [remotePeers, setRemotePeers] = useState<RemotePeerPresence[]>([]);
  const [departure, setDeparture] = useState<string[]>([]);
  const previousPeers = useRef<RemotePeerPresence[]>([]);
  useEffect(() => {
    if (state.status !== 'connected') {
      previousPeers.current = [];
      setDeparture(current => current.length ? [] : current);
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

  const transformSequence = useRef(0);
  const activeTransform = useRef<{
    cancelled?: boolean;
    preview: DragPreview | null;
    before: DecorationTransformTarget[];
    sourceRole: RoleDocument;
    discardedIds?: Set<string>;
    draft: TransformDraft;
  } | null>(null);
  const engineRef = useRef<CollabSessionEngine | null>(null);
  const profileRef = useRef<CollabPeerProfile>(state.profile);
  const selectedIdsRef = useRef<readonly string[]>(selectedIds);
  const previousRole = useRef<RoleDocument | null>(null);
  const autoJoinAttemptedRef = useRef(false);

  profileRef.current = state.profile;
  selectedIdsRef.current = selectedIds;

  const sendTransformDraft = useCallback((transforms: readonly DecorationTransformTarget[]) => {
    const session = activeTransform.current;
    if (!session) return;
    const items = transforms.filter(item => session.draft.has(item.id));
    motion.localTransformIds = items.length ? new Set(items.map(item => item.id)) : undefined;
    session.preview = nextTransformPreview(session.preview, items, session.before,
      () => 'transform:' + ++transformSequence.current);
    engineRef.current?.setLocalTransformPreview(session.preview);
  }, [motion]);

  const finishTransformPreview = useCallback((commit: boolean, txId?: string) => {
    const session = activeTransform.current;
    if (!session) return;
    activeTransform.current = null;
    motion.localTransformIds = undefined;
    const engine = engineRef.current;
    if (!engine?.canEdit()) return false;
    const before = engine.committedRole();
    const shouldCommit = commit && !session.cancelled;
    let draft = session.draft;
    if (shouldCommit) {
      const retained = engine.retainDecorationIds(session.sourceRole, [...draft.keys()]);
      if (retained.length !== draft.size) draft = new Map(retained.map(id => [id, session.draft.get(id)!]));
    }
    const after = shouldCommit ? applyTransformDraft(before, draft) : before;
    const changed = shouldCommit && engine.applyLocalDiff(before, after, txId);
    engine.setLocalTransformPreview(null);
    setRoleDirect(after);
    motion.draw?.(true);
    return changed;
  }, [motion, setRoleDirect]);

  // Bind the imperative bridge for useRoleHistoryController & useEditorSessionController
  useEffect(() => {
    bridgeRef.current = {
      isActive: () => engineRef.current?.canEdit() ?? false,
      commitPatch: (before, after, patch, txId) => engineRef.current?.applyLocalPatch(before, after, patch, txId) ?? false,
      commitDiff: (before, after, txId) => engineRef.current?.applyLocalDiff(before, after, txId) ?? false,
      previewTransform: (before, after) => {
        const engine = engineRef.current;
        if (!engine?.canEdit() || activeTransform.current?.cancelled) return;
        let draft = createTransformDraft(before, after);
        if (!activeTransform.current && !draft.size) return;
        const session = activeTransform.current ??= { preview: null, before, draft, sourceRole: engine.committedRole() };
        // Another input event from the same gesture must not re-add a target
        // that was removed or replaced by a peer after the gesture began.
        const discarded = session.discardedIds;
        if (discarded) draft = new Map([...draft].filter(([id]) => !discarded.has(id)));
        session.draft = draft;
        sendTransformDraft(after);
      },
      finishTransformPreview,
      committedTransformRole: () => activeTransform.current ? engineRef.current?.committedRole() : undefined,
      committedRole: () => engineRef.current?.committedRole(),
      replaceDocument: (role, txId) => {
        engineRef.current?.replaceFromRole(role, txId);
      },
      undo: (txId) => engineRef.current?.undo(txId) ?? 'empty',
      redo: (txId) => engineRef.current?.redo(txId) ?? 'empty',
      syncHistoryState: (action, liveRoleCrdtTxIds) => {
        engineRef.current?.syncHistoryState(action, liveRoleCrdtTxIds);
      }
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [bridgeRef, finishTransformPreview, sendTransformDraft]);

  // Sync local selection to Awareness
  useEffect(() => {
    engineRef.current?.setLocalSelection(selectedIds);
  }, [selectedIds]);

  const teardownEngine = useCallback(() => {
    finishTransformPreview(false);
    if (engineRef.current) {
      engineRef.current.destroy();
      engineRef.current = null;
    }
    motion.current = [];
    setLayerPeers([]);
    setRemotePeers([]);
  }, [finishTransformPreview, motion]);

  const connectEngine = useCallback(
    async (options: {
      roomId: string;
      transportMode: CollabTransportMode;
      authToken?: string;
      password?: string;
      hasPassword?: boolean;
      fallbackRole?: RoleDocument;
    }) => {
      teardownEngine();
      previousRole.current = roleRef.current;
      clearHistory();
      setState((prev) => ({
        ...prev,
        status: 'connecting',
        roomId: options.roomId,
        transportMode: options.transportMode,
        hasPassword: Boolean(options.hasPassword),
        errorMessage: null
      }));
      syncRoomQueryUrl(options.roomId, options.transportMode);

      const { CollabSessionEngine } = await loadCollabRuntime();
      const engine = new CollabSessionEngine({
        roomId: options.roomId,
        transportMode: options.transportMode,
        profile: profileRef.current,
        authToken: options.authToken,
        password: options.password,
        fallbackRole: options.fallbackRole,
        callbacks: {
          onStatusChange: (status, errorMessage = null, hasPassword) => {
            setState((prev) => ({
              ...prev,
              status,
              errorMessage: errorMessage ?? null,
              ...(hasPassword !== undefined ? { hasPassword } : {})
            }));
            if (status === 'auth-required' && previousRole.current) {
              activeTransform.current = null;
              motion.localTransformIds = undefined;
              setRoleDirect(previousRole.current);
              clearHistory();
            }
            if (status === 'connected') {
              setStatus(t('collab.statusConnected', { roomId: options.roomId }));
            } else if (status === 'reconnecting') {
              if (activeTransform.current) activeTransform.current.preview = null;
              setStatus(t('collab.statusReconnecting'));
            } else if (status === 'auth-required') {
              setStatus(t('collab.statusPasswordRequired'));
            } else if (status === 'error' && errorMessage) {
              setStatus(errorMessage);
            }
          },
          onRemoteRoleChange: (nextRole, replaced) => {
            const session = activeTransform.current;
            if (session && (replaced || session.cancelled)) {
              // Consume the pending release without applying an old draft to
              // matching layer IDs in a different document.
              session.cancelled = true;
              session.preview = null;
              session.draft = new Map();
              motion.localTransformIds = undefined;
              engineRef.current?.setLocalTransformPreview(null);
              setRoleDirect(nextRole);
              return;
            }
            if (!session) {
              setRoleDirect(nextRole);
              return;
            }
            const targetIds = session.before.map(item => item.id);
            const retained = engineRef.current?.retainDecorationIds(session.sourceRole, targetIds) ?? [];
            const baseline = captureDecorationTransforms(nextRole, retained);
            if (baseline.length !== targetIds.length) {
              const remaining = new Set(baseline.map(item => item.id));
              const discarded = session.discardedIds ??= new Set();
              for (const id of targetIds) if (!remaining.has(id)) discarded.add(id);
              session.draft = new Map([...session.draft].filter(([id]) => remaining.has(id)));
              if (!remaining.size) session.cancelled = true;
            }
            const previous = session.preview;
            const baselineChanges = createTransformDraft(session.before, baseline);
            if (previous?.items.some(item => baselineChanges.has(item.id))) session.preview = null;
            session.before.splice(0, session.before.length, ...baseline);
            const local = applyTransformDraft(nextRole, session.draft);
            setRoleDirect(local);
            if (previous) sendTransformDraft(captureDecorationTransforms(local, [...session.draft.keys()]));
          },
          onMotion(peers, dragging) {
            motion.current = peers;
            motion.draw?.(dragging);
          },
          onPeersChange: (peers) => {
            motion.current = peers;
            setLayerPeers(previous => previous.length === peers.length && peers.every((peer, i) => {
              const old = previous[i];
              return peer.clientId === old.clientId && peer.name === old.name && peer.color === old.color
                && peer.selectedIds === old.selectedIds;
            }) ? previous : peers);
            setRemotePeers(peers);
          }
        }
      });

      engineRef.current = engine;
      engine.setLocalSelection(selectedIdsRef.current);
    },
    [clearHistory, motion, roleRef, sendTransformDraft, setRoleDirect, setStatus, teardownEngine]
  );

  const createRoom = useCallback(
    async (options: CreateRoomOptions = {}) => {
      const transportMode: CollabTransportMode = options.transportMode ?? 'websocket';
      setState((prev) => ({ ...prev, status: 'connecting', errorMessage: null }));
      try {
        const { createCollabRoomOnServer } = await loadCollabRuntime();
        const created = await createCollabRoomOnServer(roleRef.current, {
          password: options.password,
          transportMode
        });
        await connectEngine({
          roomId: created.roomId,
          transportMode,
          authToken: created.authToken,
          password: transportMode === 'local' ? options.password : undefined,
          hasPassword: created.hasPassword,
          fallbackRole: roleRef.current
        });
        return created.roomId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setState((prev) => ({ ...prev, status: 'error', errorMessage: message }));
        setStatus(message);
        return null;
      }
    },
    [connectEngine, roleRef, setStatus]
  );

  const joinRoom = useCallback(
    async (options: JoinRoomOptions) => {
      const parsed = parseRoomInput(options.roomId);
      if (!parsed.roomId) return;
      const transportMode = options.transportMode ?? parsed.transportMode ?? 'websocket';
      await connectEngine({
        roomId: parsed.roomId,
        transportMode,
        password: options.password
      });
    },
    [connectEngine]
  );

  const submitPassword = useCallback(async (password: string): Promise<boolean> => {
    const engine = engineRef.current;
    if (!engine) return false;
    return engine.submitPassword(password);
  }, []);

  const leaveRoom = useCallback(() => {
    teardownEngine();
    if (state.hasPassword && previousRole.current) setRoleDirect(previousRole.current);
    previousRole.current = null;
    clearHistory();
    syncRoomQueryUrl(null, 'websocket');
    setState((prev) => ({
      ...prev,
      status: 'disconnected',
      roomId: null,
      hasPassword: false,
      errorMessage: null
    }));
    setStatus(t('collab.statusLeft'));
  }, [clearHistory, setRoleDirect, setStatus, state.hasPassword, teardownEngine]);

  const updateProfile = useCallback((next: Partial<CollabPeerProfile>) => {
    setState((prev) => {
      const merged: CollabPeerProfile = {
        name: (next.name ?? prev.profile.name).trim().slice(0, 24) || prev.profile.name,
        color: next.color ?? prev.profile.color
      };
      saveStoredProfile(merged);
      engineRef.current?.setLocalProfile(merged);
      return { ...prev, profile: merged };
    });
  }, []);

  const updateDragPreview = useCallback((preview: DragPreview | null, cursor?: CollabCursorPoint | null) => {
    engineRef.current?.setLocalDragPreview(preview, cursor);
  }, []);

  const updateCursor = useCallback((point: CollabCursorPoint | null) => {
    engineRef.current?.setLocalCursor(point);
  }, []);

  const copyShareLink = useCallback(async (): Promise<boolean> => {
    if (!state.roomId) return false;
    const url = buildCollabShareUrl(state.roomId, state.transportMode);
    try {
      await navigator.clipboard.writeText(url);
      setStatus(t('collab.statusCopiedLink'));
      return true;
    } catch {
      setStatus(url);
      return false;
    }
  }, [setStatus, state.roomId, state.transportMode]);

  // Auto-join if URL contains ?room=<id> on initial load
  useEffect(() => {
    if (autoJoinAttemptedRef.current) return;
    autoJoinAttemptedRef.current = true;
    const initial = readInitialRoomParams();
    if (!initial) return;
    void connectEngine({
      roomId: initial.roomId,
      transportMode: initial.transportMode
    });
  }, [connectEngine]);

  // Navigation can still be cancelled at beforeunload. Only pagehide means
  // the page actually left, and a cached page can later resume in place.
  useEffect(() => {
    const handleUnload = (event: PageTransitionEvent) => {
      engineRef.current?.checkpointForReload();
      if (event.persisted) {
        engineRef.current?.suspendForPageCache();
        return;
      }
      engineRef.current?.destroy();
      engineRef.current = null;
    };
    const handleShow = (event: PageTransitionEvent) => {
      if (event.persisted) engineRef.current?.resumeFromPageCache();
    };
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('pageshow', handleShow);
    return () => {
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('pageshow', handleShow);
      teardownEngine();
    };
  }, [teardownEngine]);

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
    departureNotice: departure.length ? t('collab.peerLeft', { name: departure.join(', ') }) : '',
    createRoom,
    joinRoom,
    submitPassword,
    leaveRoom,
    updateProfile,
    updateCursor,
    updateDragPreview,
    copyShareLink
  };
}

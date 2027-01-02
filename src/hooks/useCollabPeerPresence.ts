import { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n';
import type { CollabRoomState, RemotePeerPresence } from '../types/collab';
import { useStableController } from './useStableController';

export function useCollabPeerPresence(status: CollabRoomState['status']) {
  const [layerPeers, setLayerPeers] = useState<RemotePeerPresence[]>([]);
  const [remotePeers, setRemotePeers] = useState<RemotePeerPresence[]>([]);
  const [departure, setDeparture] = useState<string[]>([]);
  const previousPeers = useRef<RemotePeerPresence[]>([]);

  useEffect(() => {
    if (status !== 'connected') {
      previousPeers.current = [];
      setDeparture(current => (current.length ? [] : current));
      return;
    }
    const online = new Set(remotePeers.map(peer => peer.clientId));
    const left = previousPeers.current.filter(peer => !online.has(peer.clientId));
    previousPeers.current = remotePeers;
    if (left.length) setDeparture(names => [...names, ...left.map(peer => peer.name)]);
  }, [remotePeers, status]);

  useEffect(() => {
    if (!departure.length) return;
    const timer = window.setTimeout(() => setDeparture([]), 4500);
    return () => window.clearTimeout(timer);
  }, [departure]);

  const actions = useStableController({}, () => ({
    clearPeers() {
      setLayerPeers([]);
      setRemotePeers([]);
    },
    updatePeers(peers: RemotePeerPresence[]) {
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
  }));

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
    remotePeers,
    remotePeersByLayerId,
    departureNotice: departure.map(name => t('collab.peerLeft', { name })).join(' · '),
    clearPeers: actions.clearPeers,
    updatePeers: actions.updatePeers
  };
}

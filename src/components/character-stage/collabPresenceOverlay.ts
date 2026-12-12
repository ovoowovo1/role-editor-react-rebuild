import type { Container } from 'pixi.js';
import type { RemotePeerPresence } from '../../types/collab';
import { peerColor } from './peerSelectionGlow';

// Keep cursors outside the renderer and exports. Reuse compositor layers by
// client ID so moving a cursor needs only a CSS translation.
export function createPeerCursors(host: HTMLElement, root: Container) {
  const overlay = document.createElement('div');
  overlay.className = 'peer-cursors';
  overlay.setAttribute('aria-hidden', 'true');
  host.appendChild(overlay);
  const nodes = new Map<number, HTMLSpanElement>();
  let peers: readonly RemotePeerPresence[] = [];
  let frame = 0;

  function paint() {
    frame = 0;
    if (root.destroyed) return;
    for (const [id, node] of nodes) {
      if (!peers.some(peer => peer.clientId === id && peer.cursor)) {
        node.remove();
        nodes.delete(id);
      }
    }
    for (const peer of peers) {
      if (!peer.cursor) continue;
      const { x, y } = root.toGlobal(peer.cursor);
      let node = nodes.get(peer.clientId);
      if (!node) {
        node = document.createElement('span');
        overlay.appendChild(node);
        nodes.set(peer.clientId, node);
      }
      if (node.textContent !== peer.name) node.textContent = peer.name;
      if (node.dataset.color !== peer.color) {
        node.style.setProperty('--peer', '#' + peerColor(peer.color).toString(16).padStart(6, '0'));
        node.dataset.color = peer.color;
      }
      node.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
    }
  }

  function refresh() {
    if (!frame && (nodes.size || peers.some(p => p.cursor))) frame = requestAnimationFrame(paint);
  }

  return {
    update(next: readonly RemotePeerPresence[]) {
      peers = next;
      refresh();
    },
    refresh,
    destroy() {
      cancelAnimationFrame(frame);
      overlay.remove();
      nodes.clear();
      peers = [];
    }
  };
}

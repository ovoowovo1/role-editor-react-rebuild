import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { indexedPlacements } from './rolePlacementIndex';
import { type Placement, placements, setPlacement } from './rolePlacementSlots';

type YEntities = Y.Map<Y.Map<unknown>>;
type MemberMaps = Map<string, Map<string, string>>;

export function groupGeneration(g: Y.Map<unknown>): string {
  const gen = g.get('placementGeneration');
  return typeof gen === 'string' ? gen : '';
}

export function markGroupGeneration(doc: Y.Doc, g: Y.Map<unknown>) {
  g.set('placementGeneration', doc.clientID.toString(36) + '-' + Y.getState(doc.store, doc.clientID).toString(36));
}

export function placementOverlay(groups: YEntities, layers: YEntities, head?: Y.Map<unknown>) {
  const memberships: MemberMaps = new Map();
  const seedOwners = new Map<string, string[]>();
  for (const [id, g] of groups) {
    const edges = new Map<string, string>();
    memberships.set(id, edges);
    const members = g.get('members');
    if (!(members instanceof Y.Map)) continue;
    for (const [key, order] of members) {
      if (typeof order !== 'string') continue;
      edges.set(key, order);
      const owners = seedOwners.get(key);
      if (owners) owners.push(id);
      else seedOwners.set(key, [id]);
    }
  }

  let timestamp: string | undefined;
  function project(key: string, slots: readonly Placement[]) {
    let rank = 0;
    let winners: { parent: string | null; order?: string }[] | undefined;
    for (const claim of slots) {
      if (claim.timestamp && (!timestamp || claim.timestamp > timestamp)) timestamp = claim.timestamp;
      // Two-field slots in an older snapshot still need a raw membership.
      const dest = claim.parent === null ? undefined : groups.get(claim.parent);
      const order =
        claim.parent !== null && dest
          ? claim.order === undefined
            ? memberships.get(claim.parent)?.get(key)
            : claim.generation === groupGeneration(dest)
              ? claim.order
              : undefined
          : undefined;
      if (claim.parent !== null && order === undefined) continue;
      if (claim.sequence < rank) continue;
      if (!winners || claim.sequence > rank) {
        rank = claim.sequence;
        winners = [];
      }
      winners.push({ parent: claim.parent, order });
    }
    if (!winners) return;
    for (const seed of seedOwners.get(key) ?? []) memberships.get(seed)?.delete(key);
    for (const { parent, order } of winners) {
      if (parent !== null && order !== undefined) memberships.get(parent)?.set(key, order);
    }
  }

  // Map value lookup is scoped to each current entity, so Delete and Undo
  // don't accidentally move a different entity with the same readable ID.
  for (const [id, slots] of indexedPlacements(layers)) project('l:' + id, slots);
  for (const [id, slots] of indexedPlacements(groups)) project('g:' + id, slots);
  if (head) project('l:' + HEAD_LAYER_ID, placements(head));
  return { memberships, timestamp };
}

export function writeOverlayPlacement(
  doc: Y.Doc,
  entity: Y.Map<unknown>,
  groups: YEntities,
  parent: string | null,
  order: string | null,
  timestamp: string | null,
  frontier?: number
) {
  const group = parent === null ? undefined : groups.get(parent);
  if (parent !== null && !group) return;
  setPlacement(doc, entity, parent, { order, generation: group ? groupGeneration(group) : '', timestamp }, frontier);
}

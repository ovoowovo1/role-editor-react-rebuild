import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../../../constants/layers';
import type { DecorationGroup, RoleDocument } from '../../../types/role';
import { compareOrderKeys } from '../fractionalIndex';
import { hasPlacementMode, placements } from '../rolePlacementSlots';
import { parseMemberKey, type RoleRoots } from './roots';

export type LayerProjection = Pick<RoleDocument, 'layerOrder' | 'decorations'>;

// Concurrent moves can leave multiple membership keys for a single child.
// Resolve them independently of display order, packet order and Y.Map iteration.
// Keep reads pure so loading a snapshot cannot generate a new sync update.
export function conflictingMemberships(
  doc: Y.Doc,
  groups: Y.Map<Y.Map<unknown>>,
  layers: Y.Map<Y.Map<unknown>>,
  head: Y.Map<unknown> | undefined,
  overlay?: Map<string, Map<string, string>>
) {
  const enabled = !overlay && hasPlacementMode(doc);
  const preferred = new Map<string, Set<string> | undefined>();
  const viable = new Map<string, boolean>();
  function viableParent(parent: string, target: string): boolean {
    const group = groups.get(parent);
    const members = group instanceof Y.Map && group.get('members');
    if (!(members instanceof Y.Map) || !members.has(target)) return false;
    const cached = viable.get(parent);
    if (cached !== undefined) return cached;
    let count = 0;
    for (const key of members.keys()) {
      const child = parseMemberKey(key);
      if (!child) continue;
      if (child.type === 'group' ? groups.has(child.id) && child.id !== parent : (child.id === HEAD_LAYER_ID || layers.has(child.id)) && ++count >= 2) {
        viable.set(parent, true);
        return true;
      }
    }
    viable.set(parent, false);
    return false;
  }

  function accepts(parent: string, key: string): boolean {
    if (!enabled) return true;
    if (!preferred.has(key)) {
      const member = parseMemberKey(key);
      const entity = member?.type === 'group' ? groups.get(member.id) : member?.id === HEAD_LAYER_ID ? head : member && layers.get(member.id);
      let winners: Set<string> | undefined;
      let sequence = 0;
      if (entity instanceof Y.Map) {
        for (const claim of placements(entity)) {
          if (claim.sequence < sequence || (claim.parent !== null && !viableParent(claim.parent, key))) continue;
          if (!winners || claim.sequence > sequence) {
            winners = new Set();
            sequence = claim.sequence;
          }
          // True concurrent explicit assignments have the same sequence.
          // Keep the existing deterministic, cycle-aware resolver for them.
          if (claim.parent !== null) winners.add(claim.parent);
        }
      }
      preferred.set(key, winners);
    }
    return preferred.get(key)?.has(parent) ?? true;
  }

  const owners = new Set<string>();
  const conflicts = new Map<string, Set<string>>();
  const valid = new Map<string, boolean>();
  const reject = (parent: string, key: string) => {
    let set = conflicts.get(parent);
    if (!set) {
      set = new Set();
      conflicts.set(parent, set);
    }
    set.add(key);
  };

  // Resolve children first. A valid nested group already has two descendants.
  // A singleton left by concurrent deletes must not reserve its last layer.
  type VisitFrame = { id: string; keys: string[]; next: number };
  const stack: VisitFrame[] = [];
  const push = (id: string) => {
    if (valid.has(id)) return;
    valid.set(id, false);
    const entry = groups.get(id);
    const members = overlay?.get(id) ?? (entry instanceof Y.Map && entry.get('members'));
    if (!(members instanceof Map || members instanceof Y.Map)) return;
    stack.push({ id, keys: [...members.keys()].sort(compareOrderKeys), next: 0 });
  };
  for (const root of [...groups.keys()].sort(compareOrderKeys)) {
    push(root);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      // Resolve every child first; marking an active frame false retains the
      // previous deterministic cycle behavior without recursive calls.
      if (frame.next < frame.keys.length) {
        const key = frame.keys[frame.next++];
        if (key.startsWith('g:') && accepts(frame.id, key)) push(key.slice(2));
        continue;
      }
      const accepted: string[] = [];
      let nested = false;
      for (const key of frame.keys) {
        const member = parseMemberKey(key);
        if (!member) continue;
        if (!accepts(frame.id, key)) {
          reject(frame.id, key);
          continue;
        }
        if (member.type === 'group') {
          if (!valid.get(member.id)) {
            reject(frame.id, key);
            continue;
          }
        } else if (member.id !== HEAD_LAYER_ID && !layers.has(member.id)) {
          reject(frame.id, key);
          continue;
        }
        if (owners.has(key)) {
          reject(frame.id, key);
          continue;
        }
        nested ||= member.type === 'group';
        accepted.push(key);
      }
      if (!nested && accepted.length < 2) {
        for (const key of accepted) reject(frame.id, key);
      } else {
        for (const key of accepted) owners.add(key);
        valid.set(frame.id, true);
      }
      stack.pop();
    }
  }
  return conflicts;
}

// The full resolver is only needed if a projected forest
// could actually change: missing or multiply owned members, cycles, or
// groups with fewer than two descendant layers.
export function groupsAlreadyCanonical(groups: DecorationGroup[], layers: LayerProjection, source?: Pick<RoleRoots['decorations'], 'get'>): boolean {
  if (groups.length === 0) return true;
  // In sparse forests, looking up just the claimed members avoids building
  // a Set from every unrelated layer. Dense forests retain the original path.
  let sparse = false;
  if (source) {
    let count = 0;
    for (const group of groups) {
      count += group.members.length;
      if (count * 4 >= layers.layerOrder.length) break;
    }
    sparse = count * 4 < layers.layerOrder.length;
  }
  let unclaimedLayers: { delete(id: string): boolean };
  if (sparse && source) {
    const claimed = new Set<string>();
    unclaimedLayers = {
      delete(id) {
        if (claimed.has(id) || (id !== HEAD_LAYER_ID && !(source.get(id) instanceof Y.Map))) return false;
        claimed.add(id);
        return true;
      }
    };
  } else unclaimedLayers = new Set(layers.layerOrder);
  const byId = new Map(groups.map(group => [group.id, group]));
  const unclaimedGroups = new Set(byId.keys());
  const counts = new Map<string, number>();
  type CountFrame = { group: DecorationGroup; next: number; total: number };
  const stack: CountFrame[] = [];
  const push = (group: DecorationGroup) => {
    counts.set(group.id, 0);
    stack.push({ group, next: 0, total: 0 });
  };
  for (const group of groups) {
    const cached = counts.get(group.id);
    if (cached !== undefined) {
      if (cached < 2) return false;
      continue;
    }
    push(group);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.next >= frame.group.members.length) {
        if (frame.total < 2) return false;
        counts.set(frame.group.id, frame.total);
        stack.pop();
        if (stack.length) stack[stack.length - 1].total += frame.total;
        continue;
      }
      const { type, id } = frame.group.members[frame.next++];
      if (!id) return false;
      if (type === 'layer') {
        if (!unclaimedLayers.delete(id)) return false;
        frame.total++;
      } else {
        const child = byId.get(id);
        if (!child || !unclaimedGroups.delete(id)) return false;
        const childCount = counts.get(child.id);
        if (childCount === undefined) push(child);
        else {
          if (childCount < 2) return false;
          frame.total += childCount;
        }
      }
    }
  }
  return true;
}

import { HEAD_LAYER_ID } from '../../constants/layers';
import type { DecorationGroup, DecorationGroupMember, RoleDocument } from '../../types/role';

function groupMembers(group: DecorationGroup): DecorationGroupMember[] {
  if (!Array.isArray(group.members)) return [];
  const members: DecorationGroupMember[] = [];
  for (const member of group.members) {
    if (!member || typeof member !== 'object') continue;
    const type = member.type;
    const id = member.id;
    if ((type === 'group' || type === 'layer') && typeof id === 'string' && id) members.push({ type, id });
  }
  return members;
}

export function membersForGroup(group: DecorationGroup): DecorationGroupMember[] {
  // groupMembers already returns a fresh array of fresh member objects.
  return groupMembers(group);
}

export function groupById(groups: DecorationGroup[]): Map<string, DecorationGroup> {
  return new Map(groups.map((group) => [group.id, group]));
}

// Explicit DFS frames preserve member order without consuming the JS call
// stack on a deeply nested or malformed imported/remote group graph.
function collectDescendantLayers(
  roots: readonly string[],
  membersForId: (id: string) => readonly DecorationGroupMember[] | undefined,
  limit = Infinity
): string[] {
  const ids: string[] = [];
  const seenGroups = new Set<string>();
  const seenLayers = new Set<string>();
  const stack: Array<{ members: readonly DecorationGroupMember[]; next: number }> = [];
  const push = (id: string) => {
    if (seenGroups.has(id)) return;
    seenGroups.add(id);
    const members = membersForId(id);
    if (members) stack.push({ members, next: 0 });
  };
  for (const root of roots) {
    if (ids.length >= limit) break;
    push(root);
    while (stack.length && !(ids.length >= limit)) {
      const frame = stack[stack.length - 1];
      if (frame.next >= frame.members.length) {
        stack.pop();
        continue;
      }
      const member = frame.members[frame.next++];
      if (member.type === 'group') push(member.id);
      else if (!seenLayers.has(member.id)) {
        seenLayers.add(member.id);
        ids.push(member.id);
      }
    }
  }
  return ids;
}

export interface GroupTreeIndex {
  readonly byId: ReadonlyMap<string, DecorationGroup>;
  readonly topLevelGroupIds: ReadonlySet<string>;
  members(group: DecorationGroup): readonly DecorationGroupMember[];
  descendantLayerIds(groupId: string): readonly string[];
}

// A finite non-negative integer limit retains only the first distinct descendant IDs.
// Omit it when callers need the entire ordered descendant list.
export function createGroupTreeIndex(groups: DecorationGroup[], descendantLimit = Infinity): GroupTreeIndex {
  const byId = groupById(groups);
  const membersById = new Map(groups.map((group) => [group.id, groupMembers(group)]));
  const nestedGroupIds = new Set<string>();
  membersById.forEach((members) => {
    members.forEach((member) => {
      if (member.type === 'group') nestedGroupIds.add(member.id);
    });
  });

  let hasCycle = false;
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const cycleStack: Array<{ id: string; members: readonly DecorationGroupMember[]; next: number }> = [];
  const pushCycle = (id: string) => {
    visiting.add(id);
    cycleStack.push({ id, members: membersById.get(id) ?? [], next: 0 });
  };
  for (const group of groups) {
    if (hasCycle) break;
    if (visited.has(group.id)) continue;
    pushCycle(group.id);
    while (cycleStack.length && !hasCycle) {
      const frame = cycleStack[cycleStack.length - 1];
      if (frame.next >= frame.members.length) {
        visiting.delete(frame.id);
        visited.add(frame.id);
        cycleStack.pop();
        continue;
      }
      const member = frame.members[frame.next++];
      if (member.type !== 'group' || !byId.has(member.id) || visited.has(member.id)) continue;
      if (visiting.has(member.id)) {
        hasCycle = true;
        break;
      }
      pushCycle(member.id);
    }
  }
  const traverse = (rootGroupId: string): string[] =>
    collectDescendantLayers([rootGroupId], id => membersById.get(id), descendantLimit);

  const descendantCache = new Map<string, readonly string[]>();
  type ResolveFrame = {
    id: string;
    members: readonly DecorationGroupMember[];
    next: number;
    ids: string[];
    seenLayers: Set<string>;
  };
  const frameFor = (id: string): ResolveFrame => ({
    id, members: membersById.get(id) ?? [], next: 0, ids: [], seenLayers: new Set()
  });
  const resolveAcyclicDescendants = (groupId: string): readonly string[] => {
    const cached = descendantCache.get(groupId);
    if (cached) return cached;
    if (!byId.has(groupId)) return [];
    const stack = [frameFor(groupId)];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.ids.length >= descendantLimit || frame.next >= frame.members.length) {
        descendantCache.set(frame.id, frame.ids);
        stack.pop();
        continue;
      }
      const member = frame.members[frame.next];
      let memberIds: readonly string[];
      if (member.type === 'group') {
        const child = descendantCache.get(member.id);
        if (!child && byId.has(member.id)) {
          stack.push(frameFor(member.id));
          continue;
        }
        memberIds = child ?? [];
      } else memberIds = [member.id];
      frame.next++;
      for (const id of memberIds) {
        if (frame.ids.length >= descendantLimit) break;
        if (frame.seenLayers.has(id)) continue;
        frame.seenLayers.add(id);
        frame.ids.push(id);
      }
    }
    return descendantCache.get(groupId) ?? [];
  };

  return {
    byId,
    topLevelGroupIds: new Set(groups.filter((group) => !nestedGroupIds.has(group.id)).map((group) => group.id)),
    members(group) {
      return membersById.get(group.id) ?? groupMembers(group);
    },
    descendantLayerIds(groupId) {
      return hasCycle ? traverse(groupId) : resolveAcyclicDescendants(groupId);
    }
  };
}

export function directParentGroupId(groups: DecorationGroup[], member: DecorationGroupMember): string | null {
  const { type, id } = member;
  if ((type !== 'layer' && type !== 'group') || typeof id !== 'string' || !id) return null;
  for (const group of groups) {
    if (!Array.isArray(group.members)) continue;
    for (const item of group.members) {
      if (item && typeof item === 'object' && item.type === type && item.id === id) return group.id;
    }
  }
  return null;
}

export function directParentGroup(groups: DecorationGroup[], member: DecorationGroupMember): DecorationGroup | undefined {
  const parentId = directParentGroupId(groups, member);
  return parentId ? groups.find((group) => group.id === parentId) : undefined;
}

export function groupForLayer(groups: DecorationGroup[], layerId: string): DecorationGroup | undefined {
  return directParentGroup(groups, { type: 'layer', id: layerId });
}

export function isGroupDescendant(groups: DecorationGroup[], ancestorId: string, candidateId: string): boolean {
  const byId = groupById(groups);
  const seen = new Set<string>();

  const pending = [ancestorId];
  while (pending.length) {
    const id = pending.pop();
    if (id === undefined) break;
    if (seen.has(id)) continue;
    seen.add(id);
    const group = byId.get(id);
    if (!group) continue;
    const members = groupMembers(group);
    for (let i = members.length - 1; i >= 0; i--) {
      const member = members[i];
      if (member.type !== 'group') continue;
      if (member.id === candidateId) return true;
      if (!seen.has(member.id)) pending.push(member.id);
    }
  }
  return false;
}

export function descendantLayerIdsForGroup(groups: DecorationGroup[], groupId: string): string[] {
  return descendantLayerIdsFromIndex(groupById(groups), groupId);
}

/** Reuse the lookup across roots without retaining every root's result. */
export function descendantLayerIdsFromIndex(byId: ReadonlyMap<string, DecorationGroup>, groupId: string | readonly string[]): string[] {
  return collectDescendantLayers(
    typeof groupId === 'string' ? [groupId] : groupId,
    id => {
      const group = byId.get(id);
      return group ? groupMembers(group) : undefined;
    }
  );
}

export function topLevelGroupIds(groups: DecorationGroup[]): Set<string> {
  const nested = new Set<string>();
  for (const group of groups) {
    for (const member of groupMembers(group)) {
      if (member.type === 'group') nested.add(member.id);
    }
  }
  return new Set(groups.filter((group) => !nested.has(group.id)).map((group) => group.id));
}

export function withGroupMembers(
  group: DecorationGroup,
  members: DecorationGroupMember[],
  _groups?: DecorationGroup[]
): DecorationGroup {
  return {
    ...group,
    members: members.map((member) => ({ ...member }))
  };
}

export function removeMembersFromAllGroups(
  groups: DecorationGroup[],
  movingMembers: DecorationGroupMember[],
  keepGroupIds: Set<string> = new Set()
): DecorationGroup[] {
  const movingLayers = new Set<string>();
  const movingGroups = new Set<string>();
  for (const member of movingMembers) {
    if (member.type === 'layer') movingLayers.add(member.id);
    else if (member.type === 'group') movingGroups.add(member.id);
  }

  return groups.map((group) => {
    const members = groupMembers(group);
    if (keepGroupIds.has(group.id)) return { ...group, members };
    return {
      ...group,
      members: members.filter((member) => !(member.type === 'layer' ? movingLayers : movingGroups).has(member.id))
    };
  });
}

export function normalizeGroupsForRole(role: RoleDocument): DecorationGroup[] {
  const rawGroups = role.groups ?? [];
  if (rawGroups.length === 0) return [];
  const validLayerIds = new Set(role.decorations.map((item) => item.id));
  validLayerIds.add(HEAD_LAYER_ID);
  const byId = groupById(rawGroups);
  const claimedLayers = new Set<string>();
  const claimedGroups = new Set<string>();
  const normalizing = new Set<string>();
  const normalized = new Map<string, { group: DecorationGroup; descendantCount: number }>();
  const invalidGroups = new Set<string>();

  type NormalizedGroup = { group: DecorationGroup; descendantCount: number };
  type NormalizeFrame = {
    group: DecorationGroup;
    rawMembers: DecorationGroupMember[];
    next: number;
    members: DecorationGroupMember[];
    localLayerIds: Set<string>;
    descendantCount: number;
    pendingMember?: DecorationGroupMember;
  };
  const makeFrame = (group: DecorationGroup): NormalizeFrame => {
    normalizing.add(group.id);
    return { group, rawMembers: groupMembers(group), next: 0, members: [], localLayerIds: new Set(), descendantCount: 0 };
  };
  const acceptChild = (frame: NormalizeFrame, member: DecorationGroupMember, child: NormalizedGroup | null) => {
    if (!child || invalidGroups.has(member.id)) return;
    frame.members.push(member);
    frame.descendantCount += child.descendantCount;
  };
  const normalizeGroup = (group: DecorationGroup): NormalizedGroup | null => {
    const cached = normalized.get(group.id);
    if (cached) return cached;
    const stack = [makeFrame(group)];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.next >= frame.rawMembers.length) {
        normalizing.delete(frame.group.id);
        let entry: NormalizedGroup | null = null;
        if (frame.descendantCount < 2) invalidGroups.add(frame.group.id);
        else {
          for (const member of frame.members) {
            if (member.type === 'group') claimedGroups.add(member.id);
            else claimedLayers.add(member.id);
          }
          entry = { group: { ...frame.group, members: frame.members }, descendantCount: frame.descendantCount };
          normalized.set(frame.group.id, entry);
        }
        stack.pop();
        if (!stack.length) return entry;
        const parent = stack[stack.length - 1];
        const member = parent.pendingMember;
        parent.pendingMember = undefined;
        if (member) acceptChild(parent, member, entry);
        continue;
      }
      const member = frame.rawMembers[frame.next++];
      if (member.type === 'layer') {
        if (!validLayerIds.has(member.id) || claimedLayers.has(member.id) || frame.localLayerIds.has(member.id)) continue;
        frame.members.push(member);
        frame.descendantCount++;
        frame.localLayerIds.add(member.id);
        continue;
      }
      if (member.id === frame.group.id || claimedGroups.has(member.id)) continue;
      const child = byId.get(member.id);
      if (!child) continue;
      const cachedChild = normalized.get(child.id);
      if (cachedChild) acceptChild(frame, member, cachedChild);
      else if (normalizing.has(child.id)) invalidGroups.add(child.id);
      else {
        frame.pendingMember = member;
        stack.push(makeFrame(child));
      }
    }
    return null;
  };

  return rawGroups
    .map((group) => normalizeGroup(group)?.group ?? null)
    .filter((group): group is DecorationGroup => group !== null && !invalidGroups.has(group.id));
}

export function cloneGroup(group: DecorationGroup): DecorationGroup {
  return {
    ...group,
    members: groupMembers(group)
  };
}

export function groupsContainHead(groups: DecorationGroup[], groupId: string): boolean {
  return descendantLayerIdsForGroup(groups, groupId).includes(HEAD_LAYER_ID);
}

import * as Y from 'yjs';
import { yArrayStart, yMapItem, yMapRaw, yTypeItem } from './yjsInternals';

export const UNGROUP_INTENTS = 'u';
export const GROUP_LINEAGE = 'ug';
export const DEFERRED_UNGROUP = 'ud';
export const TRACK_MEMBERSHIP_ORIGIN = Symbol('track membership origin');

export function groupGeneration(item: Y.Item): string {
  const map = item.content.getContent()[0];
  const lineage = map instanceof Y.Map ? yMapItem(map, GROUP_LINEAGE)?.content.getContent()[0] : undefined;
  return typeof lineage === 'string' ? lineage : `${item.id.client.toString(36)}:${item.id.clock.toString(36)}`;
}

export type UngroupIntent = { generation: string; start: number; marker: Y.ID; roster?: string };

function encodeRoster(members: readonly Y.ID[]): string {
  const batches = new Map<number, number[]>();
  for (const { client, clock } of members) {
    const batch = batches.get(client);
    if (batch) batch.push(clock);
    else batches.set(client, [clock]);
  }
  return [...batches]
    .map(([client, batch]) => {
      let previous = 0;
      return `${client.toString(36)}:${batch
        .sort((a, b) => a - b)
        .map(clock => {
          const delta = clock - previous;
          previous = clock;
          return delta.toString(36);
        })
        .join('.')}`;
    })
    .join(';');
}

export function recordUngroupIntent(doc: Y.Doc, generation: string, start: number, members: readonly Y.ID[] = []): void {
  const roster = members.length ? `/${encodeRoster(members)}` : '';
  doc.getArray<string>(UNGROUP_INTENTS).push([`${generation}/${start.toString(36)}${roster}`]);
}

type RosterClocks = ReadonlyMap<string, { clocks: ReadonlySet<number>; max: number }>;

function rosterIntersects(roster: string, clocksByClient: RosterClocks): boolean {
  for (const batch of roster.split(';')) {
    const delimiter = batch.indexOf(':');
    if (delimiter === -1) continue;
    const wanted = clocksByClient.get(batch.slice(0, delimiter));
    if (!wanted) continue;
    const limit = wanted.max;
    let at = 0;
    let start = delimiter + 1;
    // Large rosters often match near the beginning or run past a single
    // layer's clock. Scan a small prefix without allocating the full split.
    // For late matches retain the native split path for the remaining batch.
    let stopped = false;
    for (let i = 0; i < 32; i++) {
      const dot = batch.indexOf('.', start);
      const end = dot === -1 ? batch.length : dot;
      const delta = parseInt(batch.slice(start, end), 36);
      if (!Number.isSafeInteger(delta) || delta < 0) {
        stopped = true;
        break;
      }
      at += delta;
      if (wanted.clocks.has(at)) return true;
      if (at > limit || dot === -1) {
        stopped = true;
        break;
      }
      start = dot + 1;
    }
    if (stopped) continue;
    for (const part of batch.slice(start).split('.')) {
      const delta = parseInt(part, 36);
      if (!Number.isSafeInteger(delta) || delta < 0) break;
      at += delta;
      if (wanted.clocks.has(at)) return true;
      if (at > limit) break;
    }
  }
  return false;
}

function layerClocksByClient(nextLayerIds: readonly Y.ID[]): RosterClocks {
  const byClient = new Map<string, { clocks: Set<number>; max: number }>();
  for (const { client, clock } of nextLayerIds) {
    const key = client.toString(36);
    const wanted = byClient.get(key);
    if (wanted) {
      wanted.clocks.add(clock);
      wanted.max = Math.max(wanted.max, clock);
    } else byClient.set(key, { clocks: new Set([clock]), max: clock });
  }
  return byClient;
}

export type UngroupAck = { key: string; clock: number };
const ACKS = 'uA';
const ackKey = (marker: Y.ID, author: number) => `${marker.client.toString(36)}:${marker.clock.toString(36)}/${author.toString(36)}`;

function knownAck(doc: Y.Doc, key: string): number | undefined {
  if (!doc.share.has(ACKS)) return;
  const clock = doc.getMap<number>(ACKS).get(key);
  return Number.isSafeInteger(clock) && clock !== undefined && clock >= 0 ? clock : undefined;
}

export function latestUngroupAcks(doc: Y.Doc, nextLayerIds: readonly Y.ID[], start: number): UngroupAck[] {
  if (!nextLayerIds.length) return [];
  const pending: UngroupAck[] = [];
  let clocksByClient: RosterClocks | undefined;
  for (const { marker, roster } of liveUngroupIntents(doc)) {
    if (!roster) continue;
    const key = ackKey(marker, doc.clientID);
    if (knownAck(doc, key) !== undefined) continue;
    clocksByClient ??= layerClocksByClient(nextLayerIds);
    if (rosterIntersects(roster, clocksByClient)) pending.push({ key, clock: start });
  }
  return pending;
}

export function commitUngroupAcks(doc: Y.Doc, entries: readonly UngroupAck[]): void {
  if (!entries.length) return;
  doc.transact(() => {
    const acks = doc.getMap<number>(ACKS);
    for (const { key, clock } of entries) if (!acks.has(key)) acks.set(key, clock);
  }, null);
}

const historicalKey = (client: number) => `!h.${client.toString(36)}`;

export function needsRootExit(doc: Y.Doc, entity: Y.Map<unknown>, edge: Y.Item): boolean {
  const item = yTypeItem(entity);
  if (!item) return false;
  const id = item.id;
  const clocksByClient = layerClocksByClient([id]);
  const historic = entity.get(historicalKey(edge.id.client));
  for (const { marker, roster } of liveUngroupIntents(doc)) {
    if (!roster || !rosterIntersects(roster, clocksByClient)) continue;
    const clock = knownAck(doc, ackKey(marker, edge.id.client));
    if (clock === undefined || edge.id.clock < clock || (typeof historic === 'number' && edge.id.clock <= historic)) return true;
  }
  return false;
}

// Reuse the lowest valid acknowledgement for each generation and author
// during one replay. The former predicate was true if *any* matching floor
// was <= the edge's clock, so only the minimum is needed. Do not retain the
// lookup across transactions: a peer can add or undo an acknowledgement.
export function createHistoricalReplayFloorLookup(doc: Y.Doc) {
  const floors = new Map<string, Map<number, number>>();
  return (generation: string, edge: Y.ID): boolean => {
    if (!doc.share.has(ACKS)) return false;
    let authors = floors.get(generation);
    if (!authors) {
      authors = new Map();
      floors.set(generation, authors);
    }
    const author = edge.client;
    let floor = authors.get(author);
    if (floor === undefined) {
      floor = Infinity;
      for (const { generation: active, marker } of liveUngroupIntents(doc)) {
        if (active !== generation) continue;
        const ack = knownAck(doc, ackKey(marker, author));
        if (ack !== undefined && ack < floor) floor = ack;
      }
      authors.set(author, floor);
    }
    return edge.clock >= floor;
  };
}

export function recordHistoricalReplay(entity: Y.Map<unknown>, edge: Y.Item): void {
  const key = historicalKey(edge.id.client);
  const previous = entity.get(key);
  if (typeof previous !== 'number' || edge.id.clock > previous) entity.set(key, edge.id.clock);
}

export function* liveUngroupIntents(doc: Y.Doc): Generator<UngroupIntent> {
  if (!doc.share.has(UNGROUP_INTENTS)) return;
  for (let node = yArrayStart(doc.getArray<string>(UNGROUP_INTENTS)); node; node = node.right) {
    if (node.deleted) continue;
    const values = node.content.getContent();
    for (let offset = 0; offset < values.length; offset++) {
      const value = values[offset];
      if (typeof value !== 'string') continue;
      const [generation, clock, roster] = value.split('/');
      const start = parseInt(clock, 36);
      const marker = Y.createID(node.id.client, node.id.clock + offset);
      if (generation && Number.isSafeInteger(start) && start >= 0 && start <= marker.clock) {
        yield { generation, start, marker, roster };
      }
    }
  }
}

// Attach the latest explicit-root observation to the layer's incarnation.
// Writers are independent, so a concurrent observer cannot overwrite another.
const ROOT_EXIT = '!r.';
const rootExitPrefix = (client: number) => ROOT_EXIT + client.toString(36) + '.';
export const isRootExitField = (key: string | null): boolean => key !== null && key.startsWith(ROOT_EXIT);

export function recordRootExit(doc: Y.Doc, entity: Y.Map<unknown>, exit: { id: Y.ID }): void {
  const key = rootExitPrefix(exit.id.client) + doc.clientID.toString(36);
  const before = entity.get(key);
  if (typeof before !== 'number' || exit.id.clock > before) entity.set(key, exit.id.clock);
}

export function hasRootExit(entity: Y.Map<unknown>, exit: Y.Item): boolean {
  return hasRootExitClock(entity, exit.id.client, exit.id.clock);
}

function hasRootExitClock(entity: Y.Map<unknown>, client: number, clock: number): boolean {
  const prefix = rootExitPrefix(client);
  for (const [key, value] of entity) {
    if (key.startsWith(prefix) && typeof value === 'number' && Number.isSafeInteger(value) && value >= clock) return true;
  }
  return false;
}

// Only synthetic membership edges restored while another Ungroup is active
// inherit that generation's explicit root exits. A new placement gets a new edge.
const deferredKey = (member: string) => '!d.' + member;
const edgeIdentity = (edge: Y.Item) => edge.id.client.toString(36) + ':' + edge.id.clock.toString(36);

export function stampDeferredGroupMembers(group: Y.Map<unknown>, groups: Iterable<Y.Map<unknown>>, intents: readonly UngroupIntent[]): void {
  const members = group.get('members');
  if (!(members instanceof Y.Map)) return;
  const originsByMember = new Map<string, Set<string>>();
  const memberCount = members.size;
  for (const parent of groups) {
    if (parent === group) continue;
    const raw = parent.get('members');
    if (!(raw instanceof Y.Map)) continue;
    // The earlier implementation probed every restored member in every
    // group. Most unrelated groups contain far fewer historical keys.
    const rawMap = yMapRaw(raw);
    const keys = rawMap.size < memberCount ? rawMap.keys() : members.keys();
    for (const key of keys) {
      if (!key.startsWith('l:') || !members.has(key)) continue;
      for (let edge = rawMap.get(key); edge; edge = edge.left ?? undefined) {
        if (edge.parentSub !== key) break;
        const { client, clock } = edge.id;
        if (!intents.some(({ marker, start }) => marker.client === client && clock >= start && clock < marker.clock)) continue;
        let origins = originsByMember.get(key);
        if (!origins) {
          origins = new Set();
          originsByMember.set(key, origins);
        }
        origins.add(edgeIdentity(edge));
      }
    }
  }
  // Preserve the original member and anchor order, including Yjs item IDs.
  members.forEach((_value, key) => {
    const restored = yMapItem(members, key);
    const origins = originsByMember.get(key);
    if (origins?.size && restored && !restored.deleted) {
      group.set(deferredKey(key), [edgeIdentity(restored), ...origins].join('/'));
    }
  });
}

export function deferredPromotionIds(group: Y.Map<unknown>, member: string): Y.ID[] {
  if (!member.startsWith('l:')) return [];
  const stamp = group.get(deferredKey(member));
  const generation = group.get(GROUP_LINEAGE);
  if (typeof stamp !== 'string' || typeof generation !== 'string') return [];
  const members = group.get('members');
  const edge = members instanceof Y.Map ? yMapItem(members, member) : undefined;
  if (!edge || edge.deleted) return [];
  const [restored, ...promotions] = stamp.split('/');
  if (restored !== edgeIdentity(edge)) return [];
  return promotions.flatMap(id => {
    const [rawClient, rawClock] = id.split(':');
    const client = parseInt(rawClient, 36),
      clock = parseInt(rawClock, 36);
    return Number.isSafeInteger(client) && client >= 0 && Number.isSafeInteger(clock) && clock >= 0 ? [Y.createID(client, clock)] : [];
  });
}

export function suppressDeferredMember(group: Y.Map<unknown>, member: string, entity: Y.Map<unknown> | undefined): boolean {
  return !!entity && deferredPromotionIds(group, member).some(id => hasRootExitClock(entity, id.client, id.clock));
}

export const DEFERRED_VISIBILITY = '!v';
export const deferredVisibilityKey = (generation: string, author: number) => DEFERRED_VISIBILITY + '.' + generation + '/' + author.toString(36);

export function recordDeferredVisibility(entity: Y.Map<unknown>, generation: string, restored: Y.Item): void {
  if (!entity.has(DEFERRED_VISIBILITY)) entity.set(DEFERRED_VISIBILITY, true);
  const key = deferredVisibilityKey(generation, restored.id.client);
  if (entity.get(key) !== restored.id.clock) entity.set(key, restored.id.clock);
}

export function hasActiveDeferredReveal(entity: Y.Map<unknown>, activeGenerations?: () => ReadonlySet<string>): boolean {
  const doc = entity.doc;
  if (!doc || !entity.has(DEFERRED_VISIBILITY) || entity.get('visible') !== false) return false;
  const current = yMapItem(entity, 'visible');
  if (!current || current.deleted) return false;
  if (activeGenerations) {
    // In a batch projection many layers can have old reveal markers. Match
    // the exact current visibility item first, then consult a read-local index
    // of active generations rather than parsing the entire intent log per layer.
    const prefix = DEFERRED_VISIBILITY + '.';
    const suffix = '/' + current.id.client.toString(36);
    for (const [key, value] of entity) {
      if (value === current.id.clock && key.startsWith(prefix) && key.endsWith(suffix) && activeGenerations().has(key.slice(prefix.length, -suffix.length)))
        return true;
    }
    return false;
  }
  for (const { generation } of liveUngroupIntents(doc)) {
    if (entity.get(deferredVisibilityKey(generation, current.id.client)) === current.id.clock) return true;
  }
  return false;
}

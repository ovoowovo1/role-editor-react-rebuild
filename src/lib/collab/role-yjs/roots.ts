import * as Y from 'yjs';
import type {
  BodyPartTab,
  DecorationGroupMember,
  RoleDocument
} from '../../../types/role';
import { hasActiveYjsTransaction, yMapRaw } from '../yjsInternals';

export const Y_ROOT_META = 'meta';
export const Y_ROOT_DECOS = 'decorations';
export const Y_ROOT_GROUPS = 'groups';
export const Y_ROOT_IMPORTS = 'roleImports';
export const LOCAL_YJS_ORIGIN = 'local-editor';

export const BODY_PARTS: readonly BodyPartTab[] = ['head', 'hand', 'foot', 'cape'];
// Missing metadata must project identically across peers and reloads.
export const UNKNOWN_UPDATED_AT = '1970-01-01T00:00:00.000Z';
export const TRANSFORM_KEYS = new Set(['x', 'y', 'rotation', 'scaleX', 'scaleY']);
export const HEAD_LAYER_SCALAR_KEYS = ['x', 'y', 'scaleX', 'scaleY', 'rotation', 'visible', 'opacity'] as const;
export const DECO_SCALAR_KEYS = [
  'code',
  'assetId',
  'name',
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotation',
  'visible',
  'opacity'
] as const;

export interface RoleRoots {
  meta: Y.Map<unknown>;
  decorations: Y.Map<Y.Map<unknown>>;
  groups: Y.Map<Y.Map<unknown>>;
}

// A replacement is one sequence item. Concurrent imports are ordered by Yjs
// as whole documents, so undoing one cannot resurrect layers in another.
export function imports(doc: Y.Doc) {
  return doc.getArray<Y.Map<unknown>>(Y_ROOT_IMPORTS);
}

// A delayed command can carry the same layer IDs as a newly imported role.
// Associate snapshots with their source without adding fields to exported JSON.
export type SnapshotSource = {
  meta: Y.Map<unknown>;
  layers: Map<string, Y.Map<unknown>>;
  groups: Map<string, Y.Map<unknown>>;
  orderRevision?: number;
};

interface OrderRevisionTracker {
  rev: number;
  inTransaction: boolean;
  pendingSources: SnapshotSource[];
}

const sources = new WeakMap<Y.Doc, WeakMap<RoleDocument, SnapshotSource>>();
const orderTrackers = new WeakMap<Y.Doc, OrderRevisionTracker>();

function ensureOrderTracker(doc: Y.Doc): OrderRevisionTracker {
  let tracker = orderTrackers.get(doc);
  if (tracker) return tracker;
  tracker = { rev: 0, inTransaction: hasActiveYjsTransaction(doc), pendingSources: [] };
  orderTrackers.set(doc, tracker);
  doc.on('beforeTransaction', () => {
    tracker!.inTransaction = true;
  });
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    tracker!.inTransaction = false;
    const roots = getRoleYRoots(doc);
    let orderMutated = false;
    for (const [type, keys] of transaction.changed) {
      if (
        Object.is(type, roots.decorations) ||
        Object.is(type, imports(doc)) ||
        (Object.is(type, roots.meta) && keys.has('headLayer')) ||
        keys.has('orderKey')
      ) {
        orderMutated = true;
        break;
      }
    }
    if (orderMutated) tracker!.rev += 1;
    if (tracker!.pendingSources.length) {
      for (const pending of tracker!.pendingSources) {
        pending.orderRevision = tracker!.rev;
      }
      tracker!.pendingSources.length = 0;
    }
  });
  return tracker;
}

export function getDocOrderRevision(doc: Y.Doc): number {
  return ensureOrderTracker(doc).rev;
}

export function getSnapshotSource(doc: Y.Doc, snapshot: RoleDocument): SnapshotSource | undefined {
  return sources.get(doc)?.get(snapshot);
}

export function rememberSource(
  doc: Y.Doc,
  meta: Y.Map<unknown>,
  role: RoleDocument,
  source?: SnapshotSource,
  fromLiveDoc = !source
) {
  const tracker = ensureOrderTracker(doc);
  let versions = sources.get(doc);
  if (!versions) {
    versions = new WeakMap();
    sources.set(doc, versions);
  }
  const entry: SnapshotSource = source
    ? { ...source }
    : (() => {
        const roots = getRoleYRoots(doc);
        return {
          meta,
          layers: new Map(roots.decorations.entries()),
          groups: new Map(roots.groups.entries())
        };
      })();
  if (fromLiveDoc) {
    if (tracker.inTransaction) {
      tracker.pendingSources.push(entry);
    } else {
      entry.orderRevision = tracker.rev;
    }
  }
  versions.set(role, entry);
  return role;
}

function nestedRoots(version: Y.Map<unknown>): RoleRoots {
  return {
    meta: version.get(Y_ROOT_META) as RoleRoots['meta'],
    decorations: version.get(Y_ROOT_DECOS) as RoleRoots['decorations'],
    groups: version.get(Y_ROOT_GROUPS) as RoleRoots['groups']
  };
}

export function getRoleYRoots(doc: Y.Doc): RoleRoots {
  const versions = imports(doc);
  for (let i = versions.length - 1; i >= 0; i--) {
    const version = versions.get(i);
    const id = version.get('importId');
    // Older snapshots have no marker. A restored copy of an undone import
    // must stay hidden even if a peer restored it while disconnected.
    if (typeof id !== 'string' || doc.getMap('roleImportAuthors').has(id)) return nestedRoots(version);
  }
  return {
    meta: doc.getMap<unknown>(Y_ROOT_META),
    decorations: doc.getMap<Y.Map<unknown>>(Y_ROOT_DECOS),
    groups: doc.getMap<Y.Map<unknown>>(Y_ROOT_GROUPS)
  };
}

export function retainYjsDecorationIds(doc: Y.Doc, snapshot: RoleDocument, ids: readonly string[]): string[] {
  const source = getSnapshotSource(doc, snapshot);
  const { meta, decorations } = getRoleYRoots(doc);
  if (!source || source.meta !== meta) return [];
  return ids.filter(id => source.layers.has(id) && source.layers.get(id) === decorations.get(id));
}

export function isYDocInitialized(doc: Y.Doc): boolean {
  return getRoleYRoots(doc).meta.has('schemaVersion');
}

export function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

export function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function memberKey(member: DecorationGroupMember): string {
  return member.type === 'group' ? `g:${member.id}` : `l:${member.id}`;
}

// Include raw, hidden and invalid groups: a projected group may hide a claim.
// Choose a bounded traversal without counting live entries in every group.
export function rawGroupsExcludeLayers(
  groups: RoleRoots['groups'],
  ids: string | readonly string[]
): boolean {
  if (groups.keys().next().done) return true;
  const keys = typeof ids === 'string' ? [memberKey({ type: 'layer', id: ids })] : ids.map(id => memberKey({ type: 'layer', id }));
  const largeKeys = keys.length > 16 ? new Set(keys) : undefined;
  for (const entry of groups.values()) {
    const members = entry instanceof Y.Map && entry.get('members');
    if (!(members instanceof Y.Map)) return false;
    // The internal count includes tombstones, but choosing by it is O(1).
    // Scan only if the raw map is bounded by four times the number of probes.
    // Y.Map.keys()/has() likewise accept only nondeleted current items.
    const raw = yMapRaw(members);
    if (largeKeys && raw.size <= largeKeys.size * 4) {
      for (const [key, item] of raw) if (!item.deleted && largeKeys.has(key)) return false;
    } else {
      for (const key of keys) {
        const item = raw.get(key);
        if (item && !item.deleted) return false;
      }
    }
  }
  return true;
}

export function parseMemberKey(key: string): DecorationGroupMember | null {
  if (key.startsWith('g:')) return { type: 'group', id: key.slice(2) };
  if (key.startsWith('l:')) return { type: 'layer', id: key.slice(2) };
  return null;
}

export function ensureHeadLayerMap(meta: Y.Map<unknown>): Y.Map<unknown> {
  const existing = meta.get('headLayer');
  if (existing instanceof Y.Map) return existing;
  const created = new Y.Map<unknown>();
  meta.set('headLayer', created);
  return created;
}

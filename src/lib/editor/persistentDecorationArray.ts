import type { DecorationLayer } from '../../types/role';

export const PERSISTENT_VECTOR_THRESHOLD = 128;

const BITS = 5;
const WIDTH = 1 << BITS;
const MASK = WIDTH - 1;

type TrieNode = DecorationLayer[] | TrieNode[];

interface VectorState {
  readonly length: number;
  readonly shift: number;
  readonly root: TrieNode[];
}

const vectorStates = new WeakMap<readonly DecorationLayer[], VectorState>();

function buildVectorState(items: readonly DecorationLayer[]): VectorState {
  const length = items.length;
  let nodes: TrieNode[] = [];
  for (let i = 0; i < length; i += WIDTH) {
    nodes.push(items.slice(i, i + WIDTH));
  }
  let shift = 0;
  while (nodes.length > 1) {
    const parents: TrieNode[][] = [];
    for (let i = 0; i < nodes.length; i += WIDTH) {
      parents.push(nodes.slice(i, i + WIDTH));
    }
    nodes = parents;
    shift += BITS;
  }
  return { length, shift, root: (nodes[0] as TrieNode[]) ?? [] };
}

function getAt(state: VectorState, index: number): DecorationLayer | undefined {
  if (index < 0 || index >= state.length) return undefined;
  let node: TrieNode = state.root;
  for (let shift = state.shift; shift > 0; shift -= BITS) {
    node = (node as TrieNode[])[(index >>> shift) & MASK];
  }
  return (node as DecorationLayer[])[index & MASK];
}

function isValidIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

function batchSetVector(state: VectorState, updates: ReadonlyMap<number, DecorationLayer>): VectorState {
  const cloned = new Set<object>();
  let root = state.root;
  const cloneNode = <T extends object[]>(node: T): T => {
    if (cloned.has(node)) return node;
    const copy = node.slice() as T;
    cloned.add(copy);
    return copy;
  };

  root = cloneNode(root);
  for (const [index, value] of updates) {
    if (!isValidIndex(index, state.length)) continue;
    let node: TrieNode = root;
    for (let shift = state.shift; shift > 0; shift -= BITS) {
      const slot = (index >>> shift) & MASK;
      const next: TrieNode[] = cloneNode((node as TrieNode[])[slot] as TrieNode[]);
      (node as TrieNode[])[slot] = next;
      node = next;
    }
    (node as unknown as DecorationLayer[])[index & MASK] = value;
  }

  return { length: state.length, shift: state.shift, root };
}

function parseArrayIndex(prop: string | symbol, length: number): number {
  if (typeof prop !== 'string') return -1;
  const idx = Number(prop);
  return isValidIndex(idx, length) && String(idx) === prop ? idx : -1;
}

function createPersistentProxy(state: VectorState): DecorationLayer[] {
  const target = [] as DecorationLayer[];
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === 'length') return state.length;
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < state.length; i += 1) {
            yield getAt(state, i)!;
          }
        };
      }
      const idx = parseArrayIndex(prop, state.length);
      if (idx >= 0) return getAt(state, idx);
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (parseArrayIndex(prop, state.length) >= 0) return true;
      return Reflect.has(t, prop);
    },
    ownKeys() {
      const keys: string[] = new Array(state.length + 1);
      for (let i = 0; i < state.length; i += 1) keys[i] = String(i);
      keys[state.length] = 'length';
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (prop === 'length') {
        return { value: state.length, writable: true, enumerable: false, configurable: false };
      }
      const idx = parseArrayIndex(prop, state.length);
      if (idx >= 0) {
        return { value: getAt(state, idx), writable: false, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    }
  });
  vectorStates.set(proxy, state);
  return proxy;
}

export function updateDecorationArray(
  items: DecorationLayer[],
  updates: ReadonlyMap<number, DecorationLayer>
): DecorationLayer[] {
  if (updates.size === 0) return items;
  if (items.length <= PERSISTENT_VECTOR_THRESHOLD) {
    const next = items.slice();
    for (const [index, value] of updates) {
      if (isValidIndex(index, next.length)) next[index] = value;
    }
    return next;
  }
  const baseState = vectorStates.get(items) ?? buildVectorState(items);
  return createPersistentProxy(batchSetVector(baseState, updates));
}

function sameTrie(
  left: TrieNode,
  right: TrieNode,
  shift: number,
  sameItem: (left: DecorationLayer, right: DecorationLayer) => boolean
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  if (shift === 0) {
    const a = left as DecorationLayer[];
    const b = right as DecorationLayer[];
    for (let index = 0; index < a.length; index++) {
      if (a[index] !== b[index] && !sameItem(a[index], b[index])) return false;
    }
  } else {
    const a = left as TrieNode[];
    const b = right as TrieNode[];
    for (let index = 0; index < a.length; index++) {
      if (!sameTrie(a[index], b[index], shift - BITS, sameItem)) return false;
    }
  }
  return true;
}

/** Exact equality for two persistent snapshots, including non-adjacent
 * versions. Shared immutable subtrees cannot contain different items.
 * Return undefined for arrays without an internal vector representation. */
export function samePersistentDecorationArray(
  left: readonly DecorationLayer[],
  right: readonly DecorationLayer[],
  sameItem: (left: DecorationLayer, right: DecorationLayer) => boolean
): boolean | undefined {
  const a = vectorStates.get(left);
  const b = vectorStates.get(right);
  if (!a || !b) return undefined;
  if (a.length !== b.length) return false;
  if (a.shift !== b.shift) return undefined;
  return sameTrie(a.root, b.root, a.shift, sameItem);
}

function diffTrie(
  left: TrieNode,
  right: TrieNode,
  shift: number,
  onDiff: (left: DecorationLayer, right: DecorationLayer, index: number) => boolean,
  offset = 0
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  if (shift === 0) {
    const a = left as DecorationLayer[];
    const b = right as DecorationLayer[];
    for (let index = 0; index < a.length; index++) {
      if (a[index] !== b[index] && !onDiff(a[index], b[index], offset + index)) return false;
    }
  } else {
    const a = left as TrieNode[];
    const b = right as TrieNode[];
    for (let index = 0; index < a.length; index++) {
      if (a[index] !== b[index] &&
          !diffTrie(a[index], b[index], shift - BITS, onDiff, offset + index * 2 ** shift)) return false;
    }
  }
  return true;
}

/**
 * Visit only differing leaves between two persistent decoration arrays of equal length
 * without hitting Proxy traps or scanning shared immutable subtrees.
 * Returns `true` if every differing pair satisfied `onDiff`, `false` if lengths differ
 * or `onDiff` returned `false`, and `undefined` if either array lacks a vector state.
 */
export function diffPersistentDecorationArray(
  left: readonly DecorationLayer[],
  right: readonly DecorationLayer[],
  onDiff: (left: DecorationLayer, right: DecorationLayer, index: number) => boolean
): boolean | undefined {
  const a = vectorStates.get(left);
  const b = vectorStates.get(right);
  if (!a || !b) return undefined;
  if (a.length !== b.length) return false;
  if (a.shift !== b.shift) return undefined;
  return diffTrie(a.root, b.root, a.shift, onDiff);
}

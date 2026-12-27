import { expect, it } from 'vitest';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { createRoleHistoryPatch } from '../editor/editorRoleHistoryPatch';
import { recoveryChanges, restoreField } from './recoveryChanges';
import { nextIndex } from './recoveryStore';

const role = (x: number, y = 0) => makeRoleDocument({ decorations: [makeDecorationLayer('a', { x, y })] });
const [change] = recoveryChanges(createRoleHistoryPatch(role(0), role(10))!);

it('does not let a delayed retry evict a newer record', () => {
  const newer = { operation: 'latest', bytes: 100, created: 2 };
  const retry = { operation: 'retry', bytes: 1, created: 1 };
  expect(nextIndex([newer], retry)).toEqual([newer, retry]);
  expect(nextIndex([newer], { ...retry, bytes: 4194304 })).toEqual([newer]);
});

it('restores just the requested edit without reverting another axis', () => {
  const current = role(20, 7);
  expect(restoreField(current, change, 20, 10)?.decorations[0]).toMatchObject({ x: 10, y: 7 });
  expect(current.decorations[0].x).toBe(20);
  expect(restoreField(current, change, 20, 0)?.decorations[0].x).toBe(0);
});

it('rejects stale, deleted and structural targets', () => {
  expect(restoreField(role(30), change, 20, 10)).toBeNull();
  expect(restoreField(makeRoleDocument(), change, 20, 10)).toBeNull();
  for (const field of ['id', 'presence', '__proto__', 'members']) {
    expect(restoreField(role(20), { ...change, field }, 20, 10)).toBeNull();
  }
});

it('records visibility, head transforms and multiple fields in a single patch', () => {
  const next = role(3, 4);
  next.decorations[0].visible = false;
  next.headLayer.rotation = 45;
  const changes = recoveryChanges(createRoleHistoryPatch(role(0), next)!);
  expect(changes.map(c => c.field).sort()).toEqual(['rotation', 'visible', 'x', 'y']);
  expect(changes.find(c => c.field === 'visible')).toMatchObject({ id: 'a', before: true, after: false });
});

it('deduplicates operations and bounds both bytes and count without mutating the old index', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ operation: String(i), bytes: 10 }));
  expect(nextIndex(rows, rows[3])).toHaveLength(100);
  expect(nextIndex(rows, { operation: 'new', bytes: 1 }).at(-1)).toEqual(rows[98]);
  expect(nextIndex(rows, { operation: 'large', bytes: 4194300 })).toHaveLength(1);
  expect(() => nextIndex(rows, { operation: 'oversize', bytes: 4194305 })).toThrow();
  expect(rows).toHaveLength(100);
});

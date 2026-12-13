import { describe, expect, it } from 'vitest';
import { applyRoleHistoryPatch, createHistoryIdPool } from './editorRoleHistoryPatch';
import { syncGroups } from './editorRoleUtils';
import { createRoleTransactionDraft } from './roleTransactionDraft';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import {
  groupMembershipSignature,
  makeGroupMap,
  roleWithUngrouped,
  setGroupVisibleInRole,
  ungroupedSelectedIds
} from './editorGroupMutations';

function groupedRole() {
  const child = makeDecorationGroup('child', {
    members: [{ type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }]
  });
  const parent = makeDecorationGroup('parent', {
    members: [{ type: 'group', id: 'child' }]
  });
  return makeRoleDocument({
    decorations: ['a', 'b', 'c'].map((id) => makeDecorationLayer(id)),
    groups: [parent, child]
  });
}

describe('editor group mutations', () => {
  it('keeps membership signatures stable for non-topology changes', () => {
    const current = groupedRole();
    const transformed = {
      ...current,
      decorations: current.decorations.map((item) => ({ ...item, x: item.x + 10 }))
    };
    const renamed = {
      ...current,
      groups: current.groups.map((group) => ({ ...group, name: `${group.name} renamed` }))
    };

    expect(groupMembershipSignature(transformed.groups)).toBe(groupMembershipSignature(current.groups));
    expect(groupMembershipSignature(renamed.groups)).toBe(groupMembershipSignature(current.groups));
  });

  it('changes membership signatures when group topology changes', () => {
    const current = groupedRole();
    const changed = {
      ...current,
      groups: current.groups.map((group) => group.id === 'child'
        ? {
            ...group,
            members: [
              { type: 'layer' as const, id: 'a' },
              { type: 'layer' as const, id: 'b' },
              { type: 'layer' as const, id: 'c' }
            ]
          }
        : group)
    };

    expect(groupMembershipSignature(changed.groups)).not.toBe(groupMembershipSignature(current.groups));
  });

  it('maps nested group members and returns only ungrouped selected layers', () => {
    const role = groupedRole();

    expect(makeGroupMap(role.groups).get('a')?.id).toBe('child');
    expect(ungroupedSelectedIds(role, ['a', 'c'])).toEqual(['c']);
  });

  it('renames groups via RoleTransactionDraft with structural sharing and bidirectional undo/redo', () => {
    const before = syncGroups(groupedRole());
    const pool = createHistoryIdPool();
    const draft = createRoleTransactionDraft(before, pool);
    expect(draft.patchGroupFields('child', { name: '  Details  ' })).toBe(true);
    expect(draft.patchGroupFields('parent', { name: '   ' })).toBe(false);
    expect(draft.patchGroupFields('missing', { name: 'Ignored' })).toBe(false);

    const committed = draft.finalize()!;
    expect(committed.after.groups.find((group) => group.id === 'child')?.name).toBe('Details');
    expect(committed.after.decorations).toBe(before.decorations);
    const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
    expect(undone.groups.find((group) => group.id === 'child')?.name).toBe('child');
    const redone = applyRoleHistoryPatch(undone, committed.patch, 'after');
    expect(redone.groups.find((group) => group.id === 'child')?.name).toBe('Details');
  });

  it('updates visibility recursively for nested groups and their layers', () => {
    const role = groupedRole();

    setGroupVisibleInRole(role, 'parent', false);

    expect(role.groups.every((group) => group.visible === false)).toBe(true);
    expect(role.decorations.find((item) => item.id === 'a')?.visible).toBe(false);
    expect(role.decorations.find((item) => item.id === 'b')?.visible).toBe(false);
    expect(role.decorations.find((item) => item.id === 'c')?.visible).toBe(true);
  });

  it('leaves a role unchanged when the requested group does not exist', () => {
    const role = groupedRole();
    const before = JSON.stringify(role);

    setGroupVisibleInRole(role, 'missing', false);

    expect(JSON.stringify(role)).toBe(before);
  });

  it('ungroups nested children, reparents their members, and restores item visibility', () => {
    const role = groupedRole();
    role.decorations[0].visible = false;
    role.decorations[1].visible = false;

    const next = roleWithUngrouped(role, 'child');

    expect(next.groups.map((group) => group.id)).toEqual(['parent']);
    expect(next.groups[0].members).toEqual([{ type: 'layer', id: 'a' }, { type: 'layer', id: 'b' }]);
    expect(next.decorations.slice(0, 2).every((item) => item.visible)).toBe(true);
    expect(next.decorations[2]).toBe(role.decorations[2]);
  });
});

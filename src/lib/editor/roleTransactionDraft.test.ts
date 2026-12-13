import { describe, expect, it } from 'vitest';
import { makeDecorationGroup, makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { applyRoleHistoryPatch, createHistoryIdPool, createRoleHistoryPatch } from './editorRoleHistoryPatch';
import { createRoleTransactionDraft } from './roleTransactionDraft';

describe('RoleTransactionDraft', () => {
  it('preserves structural sharing for untouched layers and matches post-hoc diff semantics', () => {
    const base = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { x: 1, y: 2 }),
        makeDecorationLayer('b', { x: 10, y: 20 }),
        makeDecorationLayer('c', { x: 30, y: 40 })
      ]
    });
    const pool = createHistoryIdPool();
    const draft = createRoleTransactionDraft(base, pool);

    expect(draft.translateDecorations(['b'], 5, -3)).toBe(true);
    const committed = draft.finalize();
    expect(committed).not.toBeNull();
    expect(committed!.directYjsEligible).toBe(true);

    // Structural sharing: untouched decoration objects keep exact identity
    expect(committed!.after.decorations[0]).toBe(base.decorations[0]);
    expect(committed!.after.decorations[2]).toBe(base.decorations[2]);
    expect(committed!.after.decorations[1]).toMatchObject({ x: 15, y: 17 });

    // Bidirectional patch parity with createRoleHistoryPatch
    const undone = applyRoleHistoryPatch(committed!.after, committed!.patch, 'before');
    const redone = applyRoleHistoryPatch(undone, committed!.patch, 'after');
    expect(undone.decorations[1]).toMatchObject({ x: 10, y: 20 });
    expect(redone.decorations[1]).toMatchObject({ x: 15, y: 17 });

    const diffPatch = createRoleHistoryPatch(base, committed!.after, createHistoryIdPool())!;
    expect(applyRoleHistoryPatch(committed!.after, diffPatch, 'before').decorations[1]).toEqual(
      undone.decorations[1]
    );
  });

  it('coalesces multiple steps and returns null when net change cancels out to base', () => {
    const base = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 10, y: 20, opacity: 1 })]
    });
    const draft = createRoleTransactionDraft(base);

    expect(draft.translateDecorations(['a'], 5, 0)).toBe(true);
    expect(draft.translateDecorations(['a'], -5, 0)).toBe(true);
    expect(draft.finalize()).toBeNull();
  });

  it('produces direct compact visibility and group metadata patches without scanning all layers', () => {
    const base = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { visible: true }),
        makeDecorationLayer('b', { visible: true })
      ],
      groups: [
        makeDecorationGroup('g1', {
          name: 'Original',
          visible: true,
          members: [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'b' }
          ]
        })
      ]
    });
    const draft = createRoleTransactionDraft(base);

    expect(draft.toggleDecorationVisibility('a')).toBe(true);
    expect(draft.patchGroupFields('g1', { name: 'Renamed' })).toBe(true);
    const committed = draft.finalize()!;
    expect(committed.directYjsEligible).toBe(true);
    expect(committed.patch.decorations.visibility?.indices).toHaveLength(1);
    expect(committed.patch.groups.fields).toHaveLength(1);

    const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
    expect(undone.decorations[0].visible).toBe(true);
    expect(undone.groups?.[0].name).toBe('Original');
    expect(undone.decorations[1]).toBe(base.decorations[1]);
  });
});

import { describe, expect, it } from 'vitest';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { makeRoleHistoryEntry } from './editorRoleHistoryPatch';
import type { RoleHistoryEntry } from './editorHistoryTypes';
import { resolveRoleHistoryRedo, resolveRoleHistoryUndo } from './editorHistoryCommands';

describe('editor history commands', () => {
  it('undoes and redoes translate entries while preserving selection ids', () => {
    const current = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 10, y: 20 })]
    });
    const entry: RoleHistoryEntry = {
      kind: 'translate',
      ids: ['a'],
      dx: 3,
      dy: -4,
      selectionIds: ['a']
    };

    const undoResult = resolveRoleHistoryUndo(current, entry);
    expect(undoResult.nextRole.decorations[0]).toMatchObject({ x: 7, y: 24 });
    expect(undoResult.inverseEntry).toEqual(entry);
    expect(undoResult.restoreSelectionIds).toEqual(['a']);

    const redoResult = resolveRoleHistoryRedo(undoResult.nextRole, undoResult.inverseEntry);
    expect(redoResult.nextRole.decorations[0]).toMatchObject({ x: 10, y: 20 });
    expect(redoResult.inverseEntry).toEqual(entry);
    expect(redoResult.restoreSelectionIds).toEqual(['a']);
  });

  it('undoes and redoes transform entries while capturing current transform for inverse step', () => {
    const current = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 9, y: 8, scaleX: 2, scaleY: 3, rotation: 45 })]
    });
    const entry: RoleHistoryEntry = {
      kind: 'transform',
      target: [{ id: 'a', x: 1, y: 2, scaleX: 1, scaleY: 1, rotation: 0 }],
      selectionIds: ['a']
    };

    const undoResult = resolveRoleHistoryUndo(current, entry);
    expect(undoResult.nextRole.decorations[0]).toMatchObject({ x: 1, y: 2, scaleX: 1, scaleY: 1, rotation: 0 });
    expect(undoResult.inverseEntry).toEqual({
      kind: 'transform',
      target: [{ id: 'a', x: 9, y: 8, scaleX: 2, scaleY: 3, rotation: 45 }],
      selectionIds: ['a']
    });
    expect(undoResult.restoreSelectionIds).toEqual(['a']);

    const redoResult = resolveRoleHistoryRedo(undoResult.nextRole, undoResult.inverseEntry);
    expect(redoResult.nextRole.decorations[0]).toMatchObject({ x: 9, y: 8, scaleX: 2, scaleY: 3, rotation: 45 });
    expect(redoResult.inverseEntry).toEqual(entry);
    expect(redoResult.restoreSelectionIds).toEqual(['a']);
  });

  it('restores and clears recorded selection on selection-aware patch undo and redo', () => {
    const before = makeRoleDocument({ name: 'before' });
    const after = makeRoleDocument({ name: 'after' });
    const entry = makeRoleHistoryEntry(before, after, ['before-id'], [])!;

    const undoResult = resolveRoleHistoryUndo(after, entry);
    expect(undoResult.nextRole.name).toBe('before');
    expect(undoResult.restoreSelectionIds).toEqual(['before-id']);
    expect(undoResult.inverseEntry).toMatchObject({
      kind: 'patch',
      selectionIds: [],
      inverseSelectionIds: ['before-id']
    });

    const redoResult = resolveRoleHistoryRedo(undoResult.nextRole, undoResult.inverseEntry);
    expect(redoResult.nextRole.name).toBe('after');
    expect(redoResult.restoreSelectionIds).toEqual([]);
  });

  it('leaves selection untouched (undefined) for non-selection patches such as camp or group metadata', () => {
    const before = makeRoleDocument({ camp: 'royal' });
    const after = makeRoleDocument({ camp: 'rebel' });
    const entry = makeRoleHistoryEntry(before, after)!;

    const undoResult = resolveRoleHistoryUndo(after, entry);
    expect(undoResult.nextRole.camp).toBe('royal');
    expect(undoResult.restoreSelectionIds).toBeUndefined();
    expect(undoResult.inverseEntry.kind === 'patch' && undoResult.inverseEntry.selectionIds).toBeUndefined();

    const redoResult = resolveRoleHistoryRedo(undoResult.nextRole, undoResult.inverseEntry);
    expect(redoResult.nextRole.camp).toBe('rebel');
    expect(redoResult.restoreSelectionIds).toBeUndefined();
  });
});

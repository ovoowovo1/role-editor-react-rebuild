import { describe, expect, it } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { makeDecorationLayer, makePartOption, makeRoleDocument } from '../../test/roleFixtures';
import { sameRole } from './editorHistoryTypes';
import { applyRoleHistoryPatch, createRoleHistoryPatch } from './editorRoleHistoryPatch';
import { cloneRole, syncGroups, touch } from './editorRoleUtils';
import {
  applyBaseRoleAppearanceUpdate,
  beginTransientSession,
  centeredMirroredCopiedDecorations,
  clipboardDecorationsFromSelection,
  commandSelectionIdsForRole,
  copyDecorationsForPaste,
  mirroredCopiedDecorations,
  pasteLocalClipboardIntoRole,
  roleWithChosenBodyPart,
  selectionIdsToRestoreForRole,
  selectionIdsForCommand
} from './editorRoleCommands';
import { roleWithPastedBaseClipboard } from './editorDecorationMutations';
import { createRoleTransactionDraft } from './roleTransactionDraft';

describe('editor role commands', () => {
  it('chooses stable selection ids before fallback ids', () => {
    const stable = ['a'];
    const fallback = ['b'];
    const secondFallback = ['c'];

    expect(selectionIdsForCommand(stable, fallback)).toEqual(['a']);
    expect(selectionIdsForCommand([], fallback)).toEqual(['b']);
    expect(selectionIdsForCommand([], [], secondFallback)).toEqual(['c']);
    expect(selectionIdsForCommand([], [])).toEqual([]);
    expect(selectionIdsForCommand(stable, fallback)).not.toBe(stable);
    expect(selectionIdsForCommand([], fallback)).not.toBe(fallback);
  });

  it('normalizes command selection ids with fallback', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')]
    });
    const fallback = ['missing', 'b', HEAD_LAYER_ID, 'b'];

    expect(commandSelectionIdsForRole(role, [], fallback)).toEqual(['b', HEAD_LAYER_ID]);
  });

  it('deduplicates restored selection ids and drops missing layers', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a'), makeDecorationLayer('b')]
    });

    expect(selectionIdsToRestoreForRole(role, ['missing', 'a', 'a', HEAD_LAYER_ID, 'b'])).toEqual([
      'a',
      HEAD_LAYER_ID,
      'b'
    ]);
  });

  it('copies and mirrors clipboard decorations without mutating the source', () => {
    const selected = [makeDecorationLayer('a', { x: 12.345, y: -8.765, scaleX: 2, scaleY: 3, rotation: 270 })];
    const clipboard = clipboardDecorationsFromSelection(selected);
    const pasted = copyDecorationsForPaste(clipboard);
    const mirroredX = mirroredCopiedDecorations(selected, 'horizontal');
    const mirroredY = mirroredCopiedDecorations(selected, 'vertical');

    expect(clipboard[0]).toEqual(selected[0]);
    expect(clipboard[0]).not.toBe(selected[0]);
    expect(pasted[0]).toMatchObject({ x: 12.345, y: -8.765, scaleX: 2, scaleY: 3 });
    expect(pasted[0].id).not.toBe(selected[0].id);
    expect(mirroredX[0]).toMatchObject({ x: -12.34, scaleX: -2, rotation: 90 });
    expect(mirroredY[0]).toMatchObject({ y: 8.77, scaleY: -3, rotation: 90 });
    expect(mirroredX[0].id).not.toBe(selected[0].id);
    expect(mirroredY[0].id).not.toBe(selected[0].id);
  });

  it('mirrors a single decoration around the role centre without moving the original', () => {
    const selected = [
      makeDecorationLayer('a', {
        x: 12.345,
        y: -8.765,
        scaleX: 2,
        scaleY: 3,
        rotation: 270,
        visible: false,
        opacity: 0.4
      })
    ];

    const copiedX = centeredMirroredCopiedDecorations(selected, 'horizontal');
    const copiedY = centeredMirroredCopiedDecorations(selected, 'vertical');

    expect(copiedX).toHaveLength(1);
    expect(copiedX[0]).toMatchObject({
      x: 0,
      y: 0,
      scaleX: -2,
      scaleY: 3,
      rotation: 90,
      visible: false,
      opacity: 0.4
    });
    expect(copiedX[0].id).not.toBe(selected[0].id);
    expect(copiedY[0].id).not.toBe(selected[0].id);

    expect(copiedY[0]).toMatchObject({
      x: 0,
      y: 0,
      scaleX: 2,
      scaleY: -3,
      rotation: 90,
      visible: false,
      opacity: 0.4
    });

    expect(selected[0]).toMatchObject({ x: 12.345, y: -8.765, scaleX: 2, scaleY: 3, rotation: 270 });
  });

  it('mirrors a multi-selection around its arithmetic centre without moving originals', () => {
    const selected = [
      makeDecorationLayer('a', { x: 10, y: 4 }),
      makeDecorationLayer('b', { x: 30, y: 14, scaleX: 2, scaleY: 3, rotation: 45 })
    ];

    const copiedX = centeredMirroredCopiedDecorations(selected, 'horizontal');
    const copiedY = centeredMirroredCopiedDecorations(selected, 'vertical');

    expect(copiedX.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: 10, y: -5 },
      { x: -10, y: 5 }
    ]);
    expect(copiedY.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: -10, y: 5 },
      { x: 10, y: -5 }
    ]);
    expect(copiedX.map(({ scaleX, scaleY, rotation }) => ({ scaleX, scaleY, rotation }))).toEqual([
      { scaleX: -1, scaleY: 1, rotation: -0 },
      { scaleX: -2, scaleY: 3, rotation: -45 }
    ]);
    expect(copiedY.map(({ scaleX, scaleY, rotation }) => ({ scaleX, scaleY, rotation }))).toEqual([
      { scaleX: 1, scaleY: -1, rotation: -0 },
      { scaleX: 2, scaleY: -3, rotation: -45 }
    ]);
  });

  it('places a mirrored multi-selection around the head origin while preserving source positions', () => {
    const selected = [
      makeDecorationLayer('a', { x: -75.3, y: -42.66 }),
      makeDecorationLayer('b', { x: -61.3, y: -39.66 })
    ];

    const copies = centeredMirroredCopiedDecorations(selected, 'horizontal');

    expect(copies.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: 7, y: -1.5 },
      { x: -7, y: 1.5 }
    ]);
    expect(selected.map(({ x, y }) => ({ x, y }))).toEqual([
      { x: -75.3, y: -42.66 },
      { x: -61.3, y: -39.66 }
    ]);
  });

  it('returns no center-mirror copies for an empty selection', () => {
    expect(centeredMirroredCopiedDecorations([], 'horizontal')).toEqual([]);
    expect(centeredMirroredCopiedDecorations([], 'vertical')).toEqual([]);
  });

  it('pastes local clipboard copies and returns ids for selection restoration', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a')]
    });
    const source = makeDecorationLayer('source', { x: 4, y: 5 });
    const result = pasteLocalClipboardIntoRole(role, [source], {
      placement: 'bottom',
      index: '1',
      scopes: { palette: true, copy: true, mergeBatch: true }
    });

    expect(result).not.toBeNull();
    expect(result?.role.decorations).toHaveLength(2);
    expect(result?.pastedIds).toHaveLength(1);
    expect(result?.pastedIds[0]).not.toBe(source.id);
    expect(result?.role.decorations[1]).toMatchObject({ x: 4, y: 5 });
    expect(role.decorations).toHaveLength(1);
  });

  it('pastes base clipboard with incremental offsets after the current selection', () => {
    const role = makeRoleDocument({
      decorations: [
        makeDecorationLayer('a', { x: 1, y: 2 }),
        makeDecorationLayer('b', { x: 10, y: 20 })
      ]
    });
    const { id: _id, ...clipboardItem } = makeDecorationLayer('copy', { x: 3, y: 4 });
    const clipboard = [clipboardItem];

    const first = roleWithPastedBaseClipboard(role, clipboard, ['a'], 8)!;
    expect(first.pastedIds).toHaveLength(1);
    expect(first.role.decorations.map((item) => item.id)).toEqual(['a', first.pastedIds[0], 'b']);
    expect(first.role.decorations[1]).toMatchObject({ x: 11, y: 12 });

    const second = roleWithPastedBaseClipboard(first.role, clipboard, first.pastedIds, 16)!;
    expect(second.role.decorations[2]).toMatchObject({ x: 19, y: 20 });
  });

  it('updates body part fields while preserving existing scale fallback', () => {
    const role = makeRoleDocument({
      parts: { head: 'old-head', hand: 'hand', foot: 'foot', cape: 'cape' },
      partFrames: { head: 2, hand: 0, foot: 0, cape: 0 },
      partScales: { head: 1.25, hand: 1, foot: 1, cape: 1 }
    });
    const option = makePartOption('new-head', { category: 'head', mockKind: 'head', frame: 7 });

    expect(roleWithChosenBodyPart(role, 'head', option)).toMatchObject({
      parts: { head: 'new-head' },
      partFrames: { head: 7 },
      partScales: { head: 1.25 }
    });

    const optionWithoutFrame = makePartOption('plain-head', { category: 'head', mockKind: 'head' });
    expect(roleWithChosenBodyPart(role, 'head', optionWithoutFrame)).toMatchObject({
      parts: { head: 'plain-head' },
      partFrames: { head: 2 },
      partScales: { head: 1.25 }
    });

    const roleWithoutExistingFrame = makeRoleDocument({
      partFrames: { head: undefined as unknown as number, hand: 0, foot: 0, cape: 0 }
    });
    expect(roleWithChosenBodyPart(roleWithoutExistingFrame, 'head', optionWithoutFrame).partFrames.head).toBe(1);
  });


  describe('base role appearance commands', () => {
    it('shares decorations while preserving group normalization', () => {
      const decoration = makeDecorationLayer('a', { x: 25, rotation: 65, visible: false });
      const role = makeRoleDocument({
        decorations: [decoration],
        groups: [{
          id: 'g',
          name: 'Legacy',
          members: [
            { type: 'layer', id: 'a' },
            { type: 'layer', id: HEAD_LAYER_ID },
            { type: 'layer', id: 'a' },
            { type: 'layer', id: 'missing' }
          ],
          visible: true
        }]
      });
      const old = syncGroups(touch({ ...cloneRole(role), camp: 'third' }));
      const actual = applyBaseRoleAppearanceUpdate(role, { type: 'camp', camp: 'third' });
      expect(sameRole(actual, old)).toBe(true);
      expect(actual.decorations).toBe(role.decorations);
      expect(actual.decorations[0]).toBe(decoration);
      expect(actual.groups).toEqual(old.groups);
      expect(actual.groups[0].members).toEqual([{ type: 'layer', id: 'a' }, { type: 'layer', id: HEAD_LAYER_ID }]);
      expect(selectionIdsToRestoreForRole(actual, [HEAD_LAYER_ID, 'a'])).toEqual([HEAD_LAYER_ID, 'a']);
    });

    it('keeps no-op camp and gender eligible to preserve an existing redo, but records changed gender', () => {
      const role = makeRoleDocument({ camp: 'royal', gender: 'male', decorations: [makeDecorationLayer('a')] });
      const changed = applyBaseRoleAppearanceUpdate(role, { type: 'gender', gender: 'female' });
      const future = createRoleHistoryPatch(role, changed)!;
      const undone = applyRoleHistoryPatch(changed, future, 'before');

      for (const command of [{ type: 'camp', camp: 'royal' }, { type: 'gender', gender: 'male' }] as const) {
        const unchanged = applyBaseRoleAppearanceUpdate(undone, command);
        // These are the exact equality and codec guards used in useEditorState.
        expect(sameRole(undone, unchanged)).toBe(true);
        expect(createRoleHistoryPatch(undone, unchanged)).toBeNull();
      }
      expect(applyRoleHistoryPatch(undone, future, 'after').gender).toBe('female');
      expect(undone.decorations).toBe(changed.decorations);
    });

    it('records a frame change for the same part ID without modifying the pose or decorations', () => {
      const source = makeRoleDocument();
      const decoration = makeDecorationLayer('a', { x: 17, scaleX: -2, rotation: 30 });
      const role = makeRoleDocument({
        parts: { ...source.parts, head: 'shared-head' },
        partFrames: { ...source.partFrames, head: 2 },
        partScales: { ...source.partScales, head: 1.35 },
        decorations: [decoration],
        headLayer: { ...source.headLayer, x: 12, scaleX: 1.2, opacity: 0.5 }
      });
      const option = makePartOption('shared-head', { category: 'head', mockKind: 'head', frame: 7 });
      const changed = applyBaseRoleAppearanceUpdate(role, { type: 'part', tab: 'head', option });
      expect(changed.parts.head).toBe(role.parts.head);
      expect(changed.partFrames.head).toBe(7);
      expect(changed.partScales).toEqual(role.partScales);
      expect(changed.headLayer).toEqual(role.headLayer);
      expect(changed.decorations).toBe(role.decorations);
      const patch = createRoleHistoryPatch(role, changed)!;
      expect(patch.decorations.fields).toEqual([]);
      const undone = applyRoleHistoryPatch(changed, patch, 'before');
      expect(undone.partFrames.head).toBe(2);
      expect(applyRoleHistoryPatch(undone, patch, 'after').partFrames.head).toBe(7);
    });

    it('retains the old strict history comparison for malformed decoration NaN', () => {
      const current = makeRoleDocument({ camp: 'royal', decorations: [makeDecorationLayer('a', { x: NaN })] });
      const old = syncGroups(touch({ ...cloneRole(current), camp: 'royal' }));
      const actual = applyBaseRoleAppearanceUpdate(current, { type: 'camp', camp: 'royal' });
      expect(actual.decorations).not.toBe(current.decorations);
      expect(sameRole(current, actual)).toBe(false);
      const oldPatch = createRoleHistoryPatch(current, old)!;
      const actualPatch = createRoleHistoryPatch(current, actual)!;
      expect(actualPatch.decorations).toEqual(oldPatch.decorations);
      expect(actualPatch.decorations.fields).toEqual([{ index: 0, before: { x: NaN }, after: { x: NaN } }]);
    });
  });

  it('captures transient transform sessions before falling back to role snapshots', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 1, y: 2 })]
    });

    const transformSession = beginTransientSession(role, ['a'], []);
    expect(transformSession.selectionIds).toEqual(['a']);
    expect(transformSession.transformBefore).toEqual([
      { id: 'a', x: 1, y: 2, scaleX: 1, scaleY: 1, rotation: 0 }
    ]);
    expect(transformSession.roleBefore).toBeNull();

    const snapshotSession = beginTransientSession(role, [], []);
    expect(snapshotSession.selectionIds).toEqual([]);
    expect(snapshotSession.transformBefore).toBeNull();
    expect(snapshotSession.roleBefore).toBe(role);
  });

  it('finalizes transient drafts into bidirectional patches or null when unchanged', () => {
    const before = makeRoleDocument({
      decorations: [makeDecorationLayer('a', { x: 1 })]
    });
    const draft = createRoleTransactionDraft(before);
    expect(draft.patchDecorationFields('a', { x: 9 })).toBe(true);
    const committed = draft.finalize();
    expect(committed).not.toBeNull();
    expect(committed!.patch.decorations.fields).toHaveLength(1);

    const unchangedDraft = createRoleTransactionDraft(before);
    expect(unchangedDraft.finalize()).toBeNull();
  });
});

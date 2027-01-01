import { describe, expect, it } from 'vitest';
import { isEditableShortcutTarget, resolveKeyboardShortcutCommand } from './keyboardShortcuts';

const selectable = { hasSelection: true, canGroupSelected: true };

describe('keyboard shortcut helpers', () => {
  it('detects editable targets without depending on a DOM test environment', () => {
    expect(isEditableShortcutTarget({ tagName: 'INPUT', type: 'text' } as unknown as EventTarget)).toBe(true);
    expect(isEditableShortcutTarget({ tagName: 'INPUT', type: 'range' } as unknown as EventTarget)).toBe(false);
    expect(isEditableShortcutTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableShortcutTarget({ isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableShortcutTarget(null)).toBe(false);
  });

  it('resolves ctrl/meta commands and ignores editable fields', () => {
    expect(resolveKeyboardShortcutCommand({ key: 'z', ctrlKey: true }, selectable)).toEqual({
      action: 'undo',
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: 'z', metaKey: true, shiftKey: true }, selectable)).toEqual({
      action: 'redo',
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: ']', code: 'BracketRight', ctrlKey: true, shiftKey: true }, selectable)).toEqual({
      action: 'moveSelectedToBoundary',
      boundary: 'top',
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: 'g', ctrlKey: true }, { hasSelection: true, canGroupSelected: false })).toBeNull();
    expect(
      resolveKeyboardShortcutCommand(
        {
          key: 'c',
          ctrlKey: true,
          target: { tagName: 'INPUT', type: 'text' } as unknown as EventTarget
        },
        selectable
      )
    ).toBeNull();
  });

  it('lets a focused range input use native value keys without disabling other shortcuts', () => {
    const target = { tagName: 'INPUT', type: 'range' } as unknown as EventTarget;
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) {
      expect(resolveKeyboardShortcutCommand({ key, target }, selectable)).toBeNull();
    }
    expect(resolveKeyboardShortcutCommand({ key: 'z', ctrlKey: true, target }, selectable)).toEqual({
      action: 'undo',
      preventDefault: true
    });
  });

  it('respects keys consumed by nested controls without disabling ordinary canvas shortcuts', () => {
    for (const key of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Escape', 'Delete']) {
      expect(resolveKeyboardShortcutCommand({ key, defaultPrevented: true }, selectable)).toBeNull();
      expect(resolveKeyboardShortcutCommand({ key, defaultPrevented: false }, selectable)).not.toBeNull();
    }
    expect(resolveKeyboardShortcutCommand({ key: 'z', ctrlKey: true, defaultPrevented: true }, selectable)).toBeNull();
  });

  it('resolves selection editing commands', () => {
    expect(resolveKeyboardShortcutCommand({ key: 'ArrowLeft' }, selectable)).toEqual({
      action: 'nudge',
      dx: -1,
      dy: 0,
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: 'Escape' }, selectable)).toEqual({
      action: 'clearSelection',
      preventDefault: false
    });
    expect(resolveKeyboardShortcutCommand({ key: 'z', shiftKey: true }, selectable)).toEqual({
      action: 'ratioBy',
      amount: 0.01,
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: '=' }, selectable)).toEqual({
      action: 'scaleBy',
      amount: 0.002,
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: 'f' }, selectable)).toEqual({
      action: 'scrollToSelected',
      preventDefault: true
    });
    expect(resolveKeyboardShortcutCommand({ key: 'f' }, { hasSelection: false, canGroupSelected: false })).toBeNull();
    expect(resolveKeyboardShortcutCommand({ key: 'Delete' }, { hasSelection: false, canGroupSelected: true })).toBeNull();
    expect(resolveKeyboardShortcutCommand({ key: 'Delete' }, { hasSelection: false, canGroupSelected: false, canDeletePin: true })).toEqual({
      action: 'deleteSelected',
      preventDefault: true
    });
    expect(
      resolveKeyboardShortcutCommand(
        {
          key: 'Delete',
          target: {
            closest: (sel: string) => (sel === 'dialog[open]' ? ({} as Element) : null)
          } as unknown as EventTarget
        },
        selectable
      )
    ).toBeNull();
  });

  it('ignores Alt-modified keys so browser navigation and AltGr layouts are not hijacked', () => {
    expect(resolveKeyboardShortcutCommand({ key: 'ArrowLeft', altKey: true }, selectable)).toBeNull();
    expect(resolveKeyboardShortcutCommand({ key: 'd', altKey: true }, selectable)).toBeNull();
    expect(resolveKeyboardShortcutCommand({ key: 'c', ctrlKey: true, altKey: true }, selectable)).toBeNull();
  });
});

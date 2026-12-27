import { useCommittedRef } from './useCommittedRef';
import { useEffect } from 'react';
import { resolveKeyboardShortcutCommand } from '../lib/keyboardShortcuts';

interface ShortcutActions {
  hasSelection: boolean;
  canGroupSelected: boolean;
  canDeletePin?: boolean;
  undo(): void;
  redo(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
  groupSelected(): void;
  deleteSelected(): void;
  clearSelection(): void;
  moveSelectedToBoundary(boundary: 'top' | 'bottom'): void;
  nudge(dx: number, dy: number): void;
  rotateBy(degrees: number): void;
  scaleBy(amount: number): void;
  ratioBy(amount: number): void;
  scrollToSelected?(): void;
}

export function useKeyboardShortcuts(actions: ShortcutActions) {
  const actionsRef = useCommittedRef(actions);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const current = actionsRef.current;
      const command = resolveKeyboardShortcutCommand(event, {
        hasSelection: current.hasSelection,
        canGroupSelected: current.canGroupSelected,
        canDeletePin: current.canDeletePin
      });

      if (!command) return;
      if (command.preventDefault) event.preventDefault();

      switch (command.action) {
        case 'moveSelectedToBoundary':
          current.moveSelectedToBoundary(command.boundary);
          return;
        case 'undo':
          current.undo();
          return;
        case 'redo':
          current.redo();
          return;
        case 'copy':
          current.copy();
          return;
        case 'paste':
          current.paste();
          return;
        case 'selectAll':
          current.selectAll();
          return;
        case 'groupSelected':
          current.groupSelected();
          return;
        case 'clearSelection':
          current.clearSelection();
          return;
        case 'deleteSelected':
          current.deleteSelected();
          return;
        case 'nudge':
          current.nudge(command.dx, command.dy);
          return;
        case 'rotateBy':
          current.rotateBy(command.degrees);
          return;
        case 'scaleBy':
          current.scaleBy(command.amount);
          return;
        case 'ratioBy':
          current.ratioBy(command.amount);
          return;
        case 'scrollToSelected':
          current.scrollToSelected?.();
          return;
        default:
          return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

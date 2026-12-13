import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  applyRolePatchToYDoc,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  yDocToRoleDocument
} from '../lib/collab/roleYjsSchema';
import { createRoleUndoManager } from '../lib/collab/roleUndo';
import { createHistoryIdPool } from '../lib/editor/editorRoleHistoryPatch';
import { createRoleTransactionDraft } from '../lib/editor/roleTransactionDraft';
import { makeDecorationLayer, makeRoleDocument } from '../test/roleFixtures';
import { useRoleDragCommands } from './useRoleDragCommands';

describe('useRoleDragCommands', () => {
  it('commits direct bidirectional translate patches to Yjs and reverts exact coordinates on consecutive drags', () => {
    const initialRole = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0, y: 0 })]
    });
    const roleRef = { current: initialRole };
    const selectedIdsRef = { current: ['deco-1'] };
    const idPool = createHistoryIdPool();

    const doc = new Y.Doc();
    replaceYDocFromRole(doc, initialRole, 'init');
    const undoManager = createRoleUndoManager(doc);

    const recordedCoords: Array<{ x: number; y: number }> = [];
    const commitDirectTranslate = vi.fn(
      (ids: readonly string[], dx: number, dy: number, _selectionIds: string[]) => {
        const draft = createRoleTransactionDraft(roleRef.current, idPool);
        expect(draft.translateDecorations(ids, dx, dy)).toBe(true);
        const committed = draft.finalize();
        expect(committed).not.toBeNull();
        if (!committed) return;
        expect(committed.directYjsEligible).toBe(true);
        roleRef.current = committed.after;
        recordedCoords.push({
          x: roleRef.current.decorations[0].x,
          y: roleRef.current.decorations[0].y
        });
        const mutated = applyRolePatchToYDoc(
          doc,
          committed.before,
          committed.after,
          committed.patch,
          LOCAL_YJS_ORIGIN
        );
        expect(mutated).toBe(true);
        undoManager.stopCapturing();
      }
    );

    let commitDrag!: (draggedIds: readonly string[], dx: number, dy: number) => void;
    function Harness() {
      const api = useRoleDragCommands({
        roleRef,
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        commitDirectTranslate
      });
      commitDrag = api.commitDrag;
      return null;
    }

    renderToStaticMarkup(createElement(Harness));

    // Drag #1: (0, 0) -> (25, -25)
    commitDrag(['deco-1'], 25, -25);
    expect(recordedCoords[0]).toEqual({ x: 25, y: -25 });
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 25, y: -25 });

    // Drag #2: (25, -25) -> (52.35, 29.32)
    commitDrag(['deco-1'], 27.35, 54.32);
    expect(recordedCoords[1]).toEqual({ x: 52.35, y: 29.32 });
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 52.35, y: 29.32 });

    // Undo reverts Drag #2 cleanly back to exact Drag #1 coordinates (25, -25)
    undoManager.undo();
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 25, y: -25 });

    undoManager.destroy();
    doc.destroy();
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  applyRoleDiffToYDoc,
  getRoleYRoots,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole,
  yDocToRoleDocument
} from '../lib/collab/roleYjsSchema';
import { makeDecorationLayer, makeRoleDocument } from '../test/roleFixtures';
import type { RoleDocument } from '../types/role';
import { useRoleDragCommands } from './useRoleDragCommands';

describe('useRoleDragCommands', () => {
  it('updates roleRef before recording history and commits exact post-drag coordinates to Yjs on consecutive drags', () => {
    const initialRole = makeRoleDocument({
      decorations: [makeDecorationLayer('deco-1', { x: 0, y: 0 })]
    });
    const roleRef = { current: initialRole };
    const selectedIdsRef = { current: ['deco-1'] };
    const setRoleDirect = (next: RoleDocument) => {
      roleRef.current = next;
    };

    const doc = new Y.Doc();
    replaceYDocFromRole(doc, initialRole, 'init');
    const roots = getRoleYRoots(doc);
    const undoManager = new Y.UndoManager([roots.meta, roots.decorations, roots.groups], {
      trackedOrigins: new Set([LOCAL_YJS_ORIGIN]),
      captureTimeout: 0
    });

    const recordedRoleRefCoords: Array<{ x: number; y: number }> = [];
    const recordRoleHistoryEntry = vi.fn(
      (
        _entry: { kind: 'translate'; ids: string[]; dx: number; dy: number; selectionIds: string[] },
        explicitDiff?: { before: RoleDocument; after: RoleDocument }
      ) => {
        const liveDeco = roleRef.current.decorations[0];
        recordedRoleRefCoords.push({ x: liveDeco.x, y: liveDeco.y });
        expect(explicitDiff).toBeDefined();
        if (!explicitDiff) return;
        const mutated = applyRoleDiffToYDoc(doc, explicitDiff.before, explicitDiff.after, LOCAL_YJS_ORIGIN);
        expect(mutated).toBe(true);
        undoManager.stopCapturing();
      }
    );

    let commitDrag!: (draggedIds: readonly string[], dx: number, dy: number) => void;
    function Harness() {
      const api = useRoleDragCommands({
        roleRef,
        setRoleDirect,
        stableSelectedIds: ['deco-1'],
        selectedIdsRef,
        recordRoleHistoryEntry,
        restoreSelection: vi.fn()
      });
      commitDrag = api.commitDrag;
      return null;
    }

    renderToStaticMarkup(createElement(Harness));

    // Drag #1: (0, 0) -> (25, -25)
    commitDrag(['deco-1'], 25, -25);
    expect(recordedRoleRefCoords[0]).toEqual({ x: 25, y: -25 });
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 25, y: -25 });

    // Drag #2: (25, -25) -> (52.35, 29.32)
    commitDrag(['deco-1'], 27.35, 54.32);
    expect(recordedRoleRefCoords[1]).toEqual({ x: 52.35, y: 29.32 });
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 52.35, y: 29.32 });

    // Undo reverts Drag #2 cleanly back to exact Drag #1 coordinates (25, -25)
    undoManager.undo();
    expect(yDocToRoleDocument(doc).decorations[0]).toMatchObject({ x: 25, y: -25 });

    undoManager.destroy();
    doc.destroy();
  });
});

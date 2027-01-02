import { type MutableRefObject, useLayoutEffect, useRef } from 'react';
import type { CollabSessionEngine } from '../lib/collab/collabSession';
import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import { captureDecorationTransforms } from '../lib/editor/editorTransformUtils';
import { applyTransformDraft, createTransformDraft, nextTransformPreview, type TransformDraft } from '../lib/editor/transformPreviewDraft';
import type { DragPreview, PeerMotionSource, RoleCollabBridge } from '../types/collab';
import type { RoleDocument } from '../types/role';
import { useStableController } from './useStableController';

interface ActiveCollabTransform {
  cancelled?: boolean;
  preview: DragPreview | null;
  before: DecorationTransformTarget[];
  sourceRole: RoleDocument;
  discardedIds?: Set<string>;
  draft: TransformDraft;
}

export function createLazyCollabBridge(bridgeRef: MutableRefObject<RoleCollabBridge | null>): RoleCollabBridge {
  return {
    isActive: () => bridgeRef.current?.isActive() ?? false,
    commitPatch: (before, after, patch, txId) => bridgeRef.current?.commitPatch?.(before, after, patch, txId) ?? false,
    commitDiff: (before, after, txId) => bridgeRef.current?.commitDiff(before, after, txId) ?? false,
    previewTransform: (before, after) => bridgeRef.current?.previewTransform?.(before, after),
    finishTransformPreview: (commit, txId) => bridgeRef.current?.finishTransformPreview?.(commit, txId),
    committedTransformRole: () => bridgeRef.current?.committedTransformRole?.(),
    committedRole: () => bridgeRef.current?.committedRole?.(),
    replaceDocument: (role, txId) => {
      bridgeRef.current?.replaceDocument(role, txId);
    },
    undo: txId => bridgeRef.current?.undo(txId) ?? 'empty',
    redo: txId => bridgeRef.current?.redo(txId) ?? 'empty',
    syncHistoryState: (action, liveRoleCrdtTxIds) => {
      bridgeRef.current?.syncHistoryState?.(action, liveRoleCrdtTxIds);
    }
  };
}

export function useCollabHistoryBridge(
  bridgeRef: MutableRefObject<RoleCollabBridge | null>,
  engineRef: MutableRefObject<CollabSessionEngine | null>,
  motion: PeerMotionSource,
  setRoleDirect: (role: RoleDocument) => void
) {
  const transformSequence = useRef(0);
  const activeTransform = useRef<ActiveCollabTransform | null>(null);

  const controller = useStableController({ engineRef, motion, setRoleDirect }, get => {
    const sendTransformDraft = (transforms: readonly DecorationTransformTarget[]) => {
      const session = activeTransform.current;
      if (!session) return;
      const { engineRef: engRef, motion: m } = get();
      const items = transforms.filter(item => session.draft.has(item.id));
      m.localTransformIds = items.length ? new Set(items.map(item => item.id)) : undefined;
      session.preview = nextTransformPreview(session.preview, items, session.before, () => 'transform:' + ++transformSequence.current);
      engRef.current?.setLocalTransformPreview(session.preview);
    };

    const finishTransformPreview = (commit: boolean, txId?: string) => {
      const session = activeTransform.current;
      if (!session) return;
      activeTransform.current = null;
      const { engineRef: engRef, motion: m, setRoleDirect: setRole } = get();
      m.localTransformIds = undefined;
      const engine = engRef.current;
      if (!engine) return undefined;
      if (!engine.canEdit()) {
        engine.setLocalTransformPreview(null);
        setRole(engine.committedRole());
        m.draw?.(true);
        return false;
      }
      const before = engine.committedRole();
      const shouldCommit = commit && !session.cancelled;
      let draft = session.draft;
      if (shouldCommit) {
        const retained = engine.retainDecorationIds(session.sourceRole, [...draft.keys()]);
        if (retained.length !== draft.size) {
          const entries: [string, NonNullable<ReturnType<typeof session.draft.get>>][] = [];
          for (const id of retained) {
            const entry = session.draft.get(id);
            if (entry) entries.push([id, entry]);
          }
          draft = new Map(entries);
        }
      }
      const after = shouldCommit ? applyTransformDraft(before, draft) : before;
      const changed = shouldCommit && engine.applyLocalDiff(before, after, txId);
      engine.setLocalTransformPreview(null);
      setRole(after);
      m.draw?.(true);
      return changed;
    };

    return {
      sendTransformDraft,
      finishTransformPreview,
      hasActiveTransform: () => Boolean(activeTransform.current),
      resetTransformPreview: () => {
        activeTransform.current = null;
        get().motion.localTransformIds = undefined;
      },
      clearTransformPreviewPacket: () => {
        if (activeTransform.current) activeTransform.current.preview = null;
      },
      rebaseTransformPreview(nextRole: RoleDocument, replaced?: boolean) {
        const session = activeTransform.current;
        const { engineRef: engRef, motion: m, setRoleDirect: setRole } = get();
        if (session && (replaced || session.cancelled)) {
          session.cancelled = true;
          session.preview = null;
          session.draft = new Map();
          m.localTransformIds = undefined;
          engRef.current?.setLocalTransformPreview(null);
          setRole(nextRole);
          return;
        }
        if (!session) {
          setRole(nextRole);
          return;
        }
        const targetIds = session.before.map(item => item.id);
        const retained = engRef.current?.retainDecorationIds(session.sourceRole, targetIds) ?? [];
        const baseline = captureDecorationTransforms(nextRole, retained);
        if (baseline.length !== targetIds.length) {
          const remaining = new Set(baseline.map(item => item.id));
          session.discardedIds ??= new Set();
          const discarded = session.discardedIds;
          for (const id of targetIds) if (!remaining.has(id)) discarded.add(id);
          session.draft = new Map([...session.draft].filter(([id]) => remaining.has(id)));
          if (!remaining.size) session.cancelled = true;
        }
        const previous = session.preview;
        const baselineChanges = createTransformDraft(session.before, baseline);
        if (previous?.items.some(item => baselineChanges.has(item.id))) session.preview = null;
        session.before.splice(0, session.before.length, ...baseline);
        const local = applyTransformDraft(nextRole, session.draft);
        setRole(local);
        if (previous) sendTransformDraft(captureDecorationTransforms(local, [...session.draft.keys()]));
      }
    };
  });

  useLayoutEffect(() => {
    bridgeRef.current = {
      isActive: () => engineRef.current?.canEdit() ?? false,
      commitPatch: (before, after, patch, txId) => engineRef.current?.applyLocalPatch(before, after, patch, txId) ?? false,
      commitDiff: (before, after, txId) => engineRef.current?.applyLocalDiff(before, after, txId) ?? false,
      previewTransform: (before, after) => {
        const engine = engineRef.current;
        if (!engine?.canEdit() || activeTransform.current?.cancelled) return;
        let draft = createTransformDraft(before, after);
        if (!activeTransform.current && !draft.size) return;
        activeTransform.current ??= { preview: null, before, draft, sourceRole: engine.committedRole() };
        const session = activeTransform.current;
        const discarded = session.discardedIds;
        if (discarded) draft = new Map([...draft].filter(([id]) => !discarded.has(id)));
        session.draft = draft;
        controller.sendTransformDraft(after);
      },
      finishTransformPreview: controller.finishTransformPreview,
      committedTransformRole: () => (activeTransform.current ? engineRef.current?.committedRole() : undefined),
      committedRole: () => engineRef.current?.committedRole(),
      replaceDocument: (role, txId) => {
        engineRef.current?.replaceFromRole(role, txId);
      },
      undo: txId => engineRef.current?.undo(txId) ?? 'empty',
      redo: txId => engineRef.current?.redo(txId) ?? 'empty',
      syncHistoryState: (action, liveRoleCrdtTxIds) => {
        engineRef.current?.syncHistoryState(action, liveRoleCrdtTxIds);
      }
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [bridgeRef, controller, engineRef]);

  return {
    hasActiveTransform: controller.hasActiveTransform,
    resetTransformPreview: controller.resetTransformPreview,
    clearTransformPreviewPacket: controller.clearTransformPreviewPacket,
    rebaseTransformPreview: controller.rebaseTransformPreview,
    finishTransformPreview: controller.finishTransformPreview
  };
}

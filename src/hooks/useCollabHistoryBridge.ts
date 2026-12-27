import { useCallback, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import type { CollabSessionEngine } from '../lib/collab/collabSession';
import { applyTransformDraft, createTransformDraft, nextTransformPreview, type TransformDraft } from '../lib/editor/transformPreviewDraft';
import type { DecorationTransformTarget } from '../lib/editor/editorHistoryTypes';
import type { DragPreview, PeerMotionSource, RoleCollabBridge } from '../types/collab';
import type { RoleDocument } from '../types/role';

export function useCollabHistoryBridge(
  bridgeRef: MutableRefObject<RoleCollabBridge | null>,
  engineRef: MutableRefObject<CollabSessionEngine | null>,
  motion: PeerMotionSource,
  setRoleDirect: (role: RoleDocument) => void
) {
  const transformSequence = useRef(0);
  const activeTransform = useRef<{
    cancelled?: boolean;
    preview: DragPreview | null;
    before: DecorationTransformTarget[];
    sourceRole: RoleDocument;
    discardedIds?: Set<string>;
    draft: TransformDraft;
  } | null>(null);

  const sendTransformDraft = useCallback((transforms: readonly DecorationTransformTarget[]) => {
    const session = activeTransform.current;
    if (!session) return;
    const items = transforms.filter(item => session.draft.has(item.id));
    motion.localTransformIds = items.length ? new Set(items.map(item => item.id)) : undefined;
    session.preview = nextTransformPreview(session.preview, items, session.before,
      () => 'transform:' + ++transformSequence.current);
    engineRef.current?.setLocalTransformPreview(session.preview);
  }, [engineRef, motion]);

  const finishTransformPreview = useCallback((commit: boolean, txId?: string) => {
    const session = activeTransform.current;
    if (!session) return;
    activeTransform.current = null;
    motion.localTransformIds = undefined;
    const engine = engineRef.current;
    if (!engine) return undefined;
    if (!engine.canEdit()) {
      engine.setLocalTransformPreview(null);
      setRoleDirect(engine.committedRole());
      motion.draw?.(true);
      return false;
    }
    const before = engine.committedRole();
    const shouldCommit = commit && !session.cancelled;
    let draft = session.draft;
    if (shouldCommit) {
      const retained = engine.retainDecorationIds(session.sourceRole, [...draft.keys()]);
      if (retained.length !== draft.size) draft = new Map(retained.map(id => [id, session.draft.get(id)!]));
    }
    const after = shouldCommit ? applyTransformDraft(before, draft) : before;
    const changed = shouldCommit && engine.applyLocalDiff(before, after, txId);
    engine.setLocalTransformPreview(null);
    setRoleDirect(after);
    motion.draw?.(true);
    return changed;
  }, [engineRef, motion, setRoleDirect]);

  // Bind the imperative bridge for useRoleHistoryController & useEditorSessionController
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
        // Another input event from the same gesture must not re-add a target
        // that was removed or replaced by a peer after the gesture began.
        const discarded = session.discardedIds;
        if (discarded) draft = new Map([...draft].filter(([id]) => !discarded.has(id)));
        session.draft = draft;
        sendTransformDraft(after);
      },
      finishTransformPreview,
      committedTransformRole: () => activeTransform.current ? engineRef.current?.committedRole() : undefined,
      committedRole: () => engineRef.current?.committedRole(),
      replaceDocument: (role, txId) => {
        engineRef.current?.replaceFromRole(role, txId);
      },
      undo: (txId) => engineRef.current?.undo(txId) ?? 'empty',
      redo: (txId) => engineRef.current?.redo(txId) ?? 'empty',
      syncHistoryState: (action, liveRoleCrdtTxIds) => {
        engineRef.current?.syncHistoryState(action, liveRoleCrdtTxIds);
      }
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [bridgeRef, engineRef, finishTransformPreview, sendTransformDraft]);

  return { activeTransform, sendTransformDraft, finishTransformPreview };
}

import { beforeEach, describe, expect, it } from 'vitest';
import { EDITOR_STAGE_MAX_SCALE, EDITOR_STAGE_MIN_SCALE } from '../constants/editor';
import { createStoreFieldRef, useEditorStore } from './editorStore';

describe('useEditorStore (Zustand)', () => {
  beforeEach(() => {
    useEditorStore.getState().resetEditorStore();
  });

  it('synchronously exposes latest role via createStoreFieldRef without dual-sync drift', () => {
    const roleRef = createStoreFieldRef('role');
    const initial = useEditorStore.getState().role;
    expect(roleRef.current).toBe(initial);

    const next = { ...initial, camp: 'royal' as const };
    useEditorStore.getState().setRoleDirect(next);
    expect(roleRef.current).toBe(next);
    expect(useEditorStore.getState().role.camp).toBe('royal');
  });

  it('clamps stageScale and toggles collapsedGroupIds cleanly', () => {
    const store = useEditorStore.getState();
    store.setStageScale(999);
    expect(useEditorStore.getState().stageScale).toBe(EDITOR_STAGE_MAX_SCALE);
    store.setStageScale(-10);
    expect(useEditorStore.getState().stageScale).toBe(EDITOR_STAGE_MIN_SCALE);

    store.toggleGroupCollapsed('g1');
    expect(useEditorStore.getState().collapsedGroupIds.has('g1')).toBe(true);
    store.toggleGroupCollapsed('g1');
    expect(useEditorStore.getState().collapsedGroupIds.has('g1')).toBe(false);

    store.addCollapsedGroupIds(['g2', 'g3']);
    expect([...useEditorStore.getState().collapsedGroupIds]).toEqual(['g2', 'g3']);
    store.replaceCollapsedGroupIds(['g4']);
    expect([...useEditorStore.getState().collapsedGroupIds]).toEqual(['g4']);
  });

  it('supports updater functions for setStatus and setSelectedTab', () => {
    const store = useEditorStore.getState();
    store.setStatus('initial');
    store.setStatus(prev => `${prev}-updated`);
    expect(useEditorStore.getState().status).toBe('initial-updated');

    store.setSelectedTab('head');
    store.setSelectedTab(prev => (prev === 'head' ? 'hand' : 'deco'));
    expect(useEditorStore.getState().selectedTab).toBe('hand');
  });
});

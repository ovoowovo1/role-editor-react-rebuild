// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import { EditorStoresProvider } from '../../store/editorStoresContext';
import { createGlobalHistoryStore } from '../../store/historyStore';
import { createShellUiStore } from '../../store/shellUiStore';
import { EditorModals } from './EditorModals';

afterEach(cleanup);

describe('EditorModals', () => {
  it('lazily mounts ShortcutHelpModal when shortcutsOpen is true', async () => {
    const role = createDefaultRole();
    const historyStore = createGlobalHistoryStore();
    const shellUiStore = createShellUiStore(
      'deco',
      () => vi.fn(),
      () => historyStore.getState()
    );
    shellUiStore.getState().setShortcutsOpen(true);

    render(
      <EditorStoresProvider shellUiStore={shellUiStore}>
        <EditorModals
          editor={{
            role,
            roleRef: { current: role },
            lockedLayerIds: new Set(),
            lockedGroupIds: new Set(),
            commitRecovery: vi.fn(),
            insertDraftSettings: { placement: 'top', index: '1', scopes: { palette: true, copy: true, mergeBatch: true } },
            setInsertDraftSettings: vi.fn()
          }}
          exportingPng={false}
          isSoloActive={false}
          collabState={{
            roomId: null,
            status: 'disconnected',
            transportMode: 'websocket',
            errorMessage: null,
            hasPassword: false,
            profile: { name: 'Me', color: '#38bdf8' }
          }}
          departureNotice=""
          canRecover={() => true}
          onWeaponAnimationChange={vi.fn()}
          onExportPng={vi.fn()}
          onCreateRoom={vi.fn().mockResolvedValue(null)}
          onJoinRoom={vi.fn().mockResolvedValue(undefined)}
          onSubmitPassword={vi.fn().mockResolvedValue(true)}
          onUpdateProfile={vi.fn()}
          onCopyLink={vi.fn()}
          onLeaveRoom={vi.fn()}
        />
      </EditorStoresProvider>
    );

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

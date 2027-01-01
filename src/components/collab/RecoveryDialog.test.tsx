// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import * as recoveryStore from '../../lib/collab/recoveryStore';
import RecoveryDialog from './RecoveryDialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RecoveryDialog', () => {
  it('shows empty state when no local recovery entries exist', async () => {
    vi.spyOn(recoveryStore, 'readRecovery').mockResolvedValue([]);
    const role = createDefaultRole();
    render(
      <RecoveryDialog
        room="room-1"
        role={role}
        roleRef={{ current: role }}
        lockedLayerIds={new Set()}
        lockedGroupIds={new Set()}
        canEdit={() => true}
        commit={vi.fn()}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('recovery-dialog')).toHaveTextContent(/尚無本機修改|No local edits yet/);
    });
  });

  it('shows alert when reading local recovery storage fails', async () => {
    vi.spyOn(recoveryStore, 'readRecovery').mockRejectedValue(new Error('idb failed'));
    const role = createDefaultRole();
    render(
      <RecoveryDialog
        room="room-1"
        role={role}
        roleRef={{ current: role }}
        lockedLayerIds={new Set()}
        lockedGroupIds={new Set()}
        canEdit={() => true}
        commit={vi.fn()}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
  });
});

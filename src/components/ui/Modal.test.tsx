// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Modal } from './Modal';

afterEach(cleanup);

describe('Modal', () => {
  it('renders nothing when closed', () => {
    render(
      <Modal open={false} title="Hidden" closeLabel="Close" onClose={vi.fn()}>
        <p>Body</p>
      </Modal>
    );
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
  });

  it('renders title, subtitle, content, footer, and invokes onClose from close button', () => {
    const onClose = vi.fn();
    render(
      <Modal
        open
        title="Confirm Action"
        subtitle="More details"
        closeLabel="Close dialog"
        onClose={onClose}
        footer={<button type="button">OK</button>}
        testId="test-modal"
      >
        <p>Modal content</p>
      </Modal>
    );

    expect(screen.getByTestId('test-modal')).toBeInTheDocument();
    expect(screen.getByText('Confirm Action')).toBeInTheDocument();
    expect(screen.getByText('More details')).toBeInTheDocument();
    expect(screen.getByText('Modal content')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('respects dismissDisabled on cancel events', () => {
    const onClose = vi.fn();
    render(
      <Modal open dismissDisabled title="Busy" closeLabel="Close" onClose={onClose} testId="busy-modal">
        <p>Working</p>
      </Modal>
    );

    fireEvent(screen.getByTestId('busy-modal'), new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
  });
});

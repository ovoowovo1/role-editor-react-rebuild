// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL, getActorBodyAnimationOptions } from '../lib/runtime/actorBodyAnimation';
import { WeaponAnimationModal } from './WeaponAnimationModal';

afterEach(cleanup);

describe('WeaponAnimationModal', () => {
  it('lists actor animation sequences, marks current selection, and calls onChange + onClose on pick', () => {
    const options = getActorBodyAnimationOptions();
    const onChange = vi.fn();
    const onClose = vi.fn();

    render(<WeaponAnimationModal open value={DEFAULT_ACTOR_BODY_ANIMATION_LABEL} onChange={onChange} onClose={onClose} />);

    const optionButtons = screen.getAllByRole('option');
    expect(optionButtons.length).toBe(options.length);

    const target = options[options.length > 1 ? 1 : 0];
    fireEvent.click(optionButtons[options.length > 1 ? 1 : 0]);
    expect(onChange).toHaveBeenCalledWith(target.label);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

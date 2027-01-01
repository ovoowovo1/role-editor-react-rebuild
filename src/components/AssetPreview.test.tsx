// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PartOption } from '../types/role';
import { AssetPreview } from './AssetPreview';

afterEach(cleanup);

describe('AssetPreview', () => {
  it('renders fallback placeholder when option is omitted', () => {
    render(<AssetPreview />);
    expect(screen.getByText('?')).toBeInTheDocument();
  });

  it('renders plain icon image when option has no atlas', () => {
    const option: PartOption = {
      id: 'opt-icon',
      code: 'deco_icon',
      category: 'deco',
      label: 'Icon Deco',
      icon: 'data:image/png;base64,iVBORw0KGgo=',
      accent: '#ffffff',
      secondary: '#000000',
      mockKind: 'deco'
    };
    const { container } = render(<AssetPreview option={option} size={40} />);
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', option.icon);
  });
});

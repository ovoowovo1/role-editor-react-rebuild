// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { GroupHeaderRow, HeadRow, LayerItemRow, ReferenceImageRow } from './LayerRows';

describe('LayerRows barrel', () => {
  it('re-exports all four layer row components', () => {
    expect(GroupHeaderRow).toBeDefined();
    expect(ReferenceImageRow).toBeDefined();
    expect(HeadRow).toBeDefined();
    expect(LayerItemRow).toBeDefined();
  });
});

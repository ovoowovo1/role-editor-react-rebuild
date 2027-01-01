import { useLayoutEffect, useRef } from 'react';
import { retainEqualArray } from '../lib/editor/editorSelectionIndex';

/**
 * Preserves the previous array reference across renders when element identities
 * are unchanged, updating the cached reference safely in `useLayoutEffect`.
 */
export function useStableArray<T>(values: T[]): T[] {
  const previous = useRef(values);
  const stable = retainEqualArray(previous.current, values);
  useLayoutEffect(() => {
    previous.current = stable;
  }, [stable]);
  return stable;
}

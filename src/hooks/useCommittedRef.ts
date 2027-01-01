import { useLayoutEffect, useRef } from 'react';

// External event handlers must not observe values from abandoned renders.
export function useCommittedRef<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}

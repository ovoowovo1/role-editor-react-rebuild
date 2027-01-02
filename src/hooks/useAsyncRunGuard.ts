import { useLayoutEffect, useRef } from 'react';
import { useStableController } from './useStableController';

export interface AsyncRunGuard {
  begin(): number;
  cancel(): void;
  isCurrent(seq: number): boolean;
  isMounted(): boolean;
}

export function useAsyncRunGuard(): AsyncRunGuard {
  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  return useStableController({}, () => ({
    begin() {
      seqRef.current += 1;
      return seqRef.current;
    },
    cancel() {
      seqRef.current += 1;
    },
    isCurrent(seq: number) {
      return mountedRef.current && seqRef.current === seq;
    },
    isMounted() {
      return mountedRef.current;
    }
  }));
}

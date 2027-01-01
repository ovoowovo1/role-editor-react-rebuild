import { useRef, useState } from 'react';

/**
 * Allocates an imperative controller once per mount whose methods read the latest
 * render inputs via `getLatest()`, avoiding cascading `useCallback` / `useMemo` chains.
 */
export function useStableController<TInput, TApi>(latest: TInput, factory: (getLatest: () => TInput) => TApi): TApi {
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const [api] = useState(() => factory(() => latestRef.current));
  return api;
}

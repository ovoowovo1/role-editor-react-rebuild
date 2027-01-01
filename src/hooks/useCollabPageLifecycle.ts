import { type MutableRefObject, useEffect } from 'react';
import type { CollabSessionEngine } from '../lib/collab/collabSession';

export function useCollabPageLifecycle(
  engineRef: MutableRefObject<CollabSessionEngine | null>,
  roomAttempt: MutableRefObject<number>,
  mounted: MutableRefObject<boolean>,
  teardownEngine: () => void
) {
  // Navigation can still be cancelled at beforeunload. Only pagehide means
  // the page actually left, and a cached page can later resume in place.
  useEffect(() => {
    mounted.current = true;
    const handleUnload = (event: PageTransitionEvent) => {
      engineRef.current?.checkpointForReload(!event.persisted);
      if (event.persisted) {
        engineRef.current?.suspendForPageCache();
        return;
      }
      roomAttempt.current += 1;
      engineRef.current?.destroy();
      engineRef.current = null;
    };
    const handleShow = (event: PageTransitionEvent) => {
      if (event.persisted) engineRef.current?.resumeFromPageCache();
    };
    const retryWhenVisible = () => {
      if (!document.hidden && navigator.onLine !== false) engineRef.current?.retryPendingConnection();
    };
    document.addEventListener('visibilitychange', retryWhenVisible);
    window.addEventListener('online', retryWhenVisible);
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('pageshow', handleShow);
    return () => {
      mounted.current = false;
      roomAttempt.current += 1;
      window.removeEventListener('pagehide', handleUnload);
      document.removeEventListener('visibilitychange', retryWhenVisible);
      window.removeEventListener('online', retryWhenVisible);
      window.removeEventListener('pageshow', handleShow);
      teardownEngine();
    };
  }, [engineRef, mounted, roomAttempt, teardownEngine]);
}

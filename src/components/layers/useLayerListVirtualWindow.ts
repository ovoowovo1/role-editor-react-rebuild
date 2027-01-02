import { type UIEvent as ReactUIEvent, type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { updateVirtualWindow, VIRTUAL_DRAG_OVERSCAN_ROWS, type VirtualGeometry, type VirtualWindow } from './layerListVirtualization';

export function useLayerListVirtualWindow(scrollRef: RefObject<HTMLDivElement | null>, virtualGeometry: VirtualGeometry) {
  const [viewportWindow, setViewportWindow] = useState<VirtualWindow>(() => ({
    startIndex: 0,
    endIndex: VIRTUAL_DRAG_OVERSCAN_ROWS + 1
  }));

  const updateWindow = useCallback(
    (scrollTop: number, viewportHeight: number) => {
      setViewportWindow(previous => updateVirtualWindow(previous, virtualGeometry, scrollTop, viewportHeight, VIRTUAL_DRAG_OVERSCAN_ROWS));
    },
    [virtualGeometry]
  );

  const handleScroll = (event: ReactUIEvent<HTMLDivElement>) => {
    const { scrollTop, clientHeight } = event.currentTarget;
    updateWindow(scrollTop, clientHeight);
  };

  const updateSizeRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const updateSize = () => {
      const viewportHeight = scrollEl.clientHeight;
      const maxScrollTop = Math.max(0, scrollEl.scrollHeight - viewportHeight);
      if (scrollEl.scrollTop > maxScrollTop) scrollEl.scrollTop = maxScrollTop;
      updateWindow(scrollEl.scrollTop, viewportHeight);
    };

    updateSizeRef.current = updateSize;
    updateSize();
  }, [scrollRef, updateWindow]);

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const resizeObserver = new ResizeObserver(() => updateSizeRef.current());
    resizeObserver.observe(scrollEl);
    return () => resizeObserver.disconnect();
  }, [scrollRef]);

  return { viewportWindow, updateWindow, handleScroll };
}

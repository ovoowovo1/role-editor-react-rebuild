import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_POSITION_RANGE } from '../constants/editor';
import { t } from '../i18n';
import { createReferenceImageUrlOwner } from '../lib/editor/referenceImageUrlResources';
import {
  createReferenceImageLayer,
  isReferenceImageFile,
  patchReferenceImageLayer,
  reconcileReferenceImageLayerOrder,
  reorderReferenceImageLayerOrder,
  sameReferenceImageSnapshot,
  type ReferenceImageHistorySnapshot
} from '../lib/editor/referenceImageModel';
import { referenceImageLayerToken, type ReferenceImageLayer, type ReferenceImageTransformPatch } from '../types/referenceImage';
import { useGlobalHistory, type GlobalHistoryController } from './useGlobalHistory';

interface UseReferenceImageLayersOptions {
  positionRange?: number;
  history?: GlobalHistoryController;
}

const EMPTY_LAYER_ORDER: string[] = [];

function loadImageSize(src: string, signal: AbortSignal): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      image.removeAttribute('src');
      reject(signal.reason);
    };
    image.onload = () => {
      cleanup();
      resolve({ width: image.naturalWidth || image.width, height: image.naturalHeight || image.height });
    };
    image.onerror = () => {
      cleanup();
      reject(new Error('Failed to load reference image.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    image.src = src;
  });
}

export function useReferenceImageLayers({ positionRange = DEFAULT_POSITION_RANGE, history }: UseReferenceImageLayersOptions = {}) {
  const fallbackHistory = useGlobalHistory();
  const globalHistory = history ?? fallbackHistory;

  const [images, setImages] = useState<ReferenceImageLayer[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [layerOrder, setLayerOrder] = useState<string[]>([]);
  const currentRef = useRef<ReferenceImageHistorySnapshot>({ images: [], selectedId: null, layerOrder: [] });
  const transientRef = useRef<ReferenceImageHistorySnapshot | null>(null);
  const [urlOwner] = useState(createReferenceImageUrlOwner);
  const committedPrunedGenerationRef = useRef(globalHistory.prunedGeneration);
  const [clearGeneration, setClearGeneration] = useState(0);
  const [submittedUrls, setSubmittedUrls] = useState<string[]>([]);
  const committedClearGenerationRef = useRef(clearGeneration);

  useEffect(() => {
    currentRef.current = { images, selectedId, layerOrder };
    const wasCleared = committedClearGenerationRef.current !== clearGeneration;
    const prunedChanged = committedPrunedGenerationRef.current !== globalHistory.prunedGeneration;
    committedClearGenerationRef.current = clearGeneration;
    committedPrunedGenerationRef.current = globalHistory.prunedGeneration;
    if (!wasCleared && !prunedChanged && !submittedUrls.length) return;

    const reachable = globalHistory.collectReachableReferenceImageUrls();
    for (const image of images) reachable.add(image.src);
    for (const image of transientRef.current?.images ?? []) reachable.add(image.src);

    const committedSubmissions = new Set(submittedUrls);
    urlOwner.collect(reachable, wasCleared ? clearGeneration : undefined, committedSubmissions);
    if (committedSubmissions.size) {
      setSubmittedUrls(urls => {
        const remaining = urls.filter(src => !committedSubmissions.has(src));
        return remaining.length === urls.length ? urls : remaining;
      });
    }
  }, [clearGeneration, globalHistory, images, layerOrder, selectedId, submittedUrls, urlOwner]);

  useEffect(() => {
    urlOwner.activate();
    return () => urlOwner.deactivate();
  }, [urlOwner]);

  const applySnapshot = useCallback((next: ReferenceImageHistorySnapshot, preserveLayerOrder = false) => {
    const snapshot = preserveLayerOrder ? { ...next, layerOrder: currentRef.current.layerOrder } : next;
    currentRef.current = snapshot;
    setImages(snapshot.images);
    setSelectedId(snapshot.selectedId);
    setLayerOrder(snapshot.layerOrder ?? EMPTY_LAYER_ORDER);
  }, []);

  const commitSnapshot = useCallback(
    (next: ReferenceImageHistorySnapshot, record = true) => {
      const previous = currentRef.current;
      if (sameReferenceImageSnapshot(previous, next)) return false;
      if (record) {
        globalHistory.push({
          domain: 'reference-image',
          before: previous,
          after: next,
          // Visibility/position edits do not own a slot in the shared layer stack.
          preserveLayerOrder: previous.layerOrder === next.layerOrder
        });
      }
      applySnapshot(next);
      return true;
    },
    [applySnapshot, globalHistory]
  );

  const selectImage = useCallback((id: string | null) => {
    if (currentRef.current.selectedId !== id) {
      currentRef.current = { ...currentRef.current, selectedId: id };
    }
    setSelectedId(current => (current === id ? current : id));
  }, []);

  const commitTransform = useCallback(() => {
    const before = transientRef.current;
    transientRef.current = null;
    if (!before) return;
    const current = currentRef.current;
    // A peer may change the layer order while the transform is held.
    // That change is not part of this local transform's history.
    const previous = { ...before, layerOrder: current.layerOrder };
    if (sameReferenceImageSnapshot(previous, current)) return;
    globalHistory.push({
      domain: 'reference-image',
      before: previous,
      after: current,
      preserveLayerOrder: true
    });
  }, [globalHistory]);

  const addImageFile = useCallback(
    async (file: File): Promise<string | null> => {
      if (!isReferenceImageFile(file)) throw new Error(t('extra.error.referenceImageType'));
      const src = URL.createObjectURL(file);
      const signal = urlOwner.begin(src);
      try {
        const { width, height } = await loadImageSize(src, signal);
        if (signal.aborted) throw signal.reason;
        commitTransform();
        const layer = createReferenceImageLayer(file.name, src, width, height, positionRange);
        const next = {
          images: [...currentRef.current.images, layer],
          selectedId: layer.id,
          layerOrder: [...(currentRef.current.layerOrder ?? []), referenceImageLayerToken(layer.id)]
        };
        urlOwner.submit(src);
        commitSnapshot(next);
        // Confirm this particular submission with the committed state batch. If
        // another batched edit displaced it, the effect may now release it.
        setSubmittedUrls(urls => [...urls, src]);
        return layer.id;
      } catch (error) {
        const cancelled = signal.aborted;
        urlOwner.fail(src);
        if (cancelled) return null;
        throw error;
      }
    },
    [commitSnapshot, commitTransform, positionRange, urlOwner]
  );

  const updateImage = useCallback(
    (id: string, patch: ReferenceImageTransformPatch, commit = true) => {
      if (commit) commitTransform();
      const nextImages = currentRef.current.images.map(image => (image.id === id ? patchReferenceImageLayer(image, patch, positionRange) : image));
      const next = {
        images: nextImages,
        selectedId: currentRef.current.selectedId,
        layerOrder: currentRef.current.layerOrder
      };
      if (!commit) {
        if (!transientRef.current) transientRef.current = currentRef.current;
        commitSnapshot(next, false);
        return;
      }
      commitSnapshot(next);
    },
    [commitSnapshot, commitTransform, positionRange]
  );

  const beginTransform = useCallback(() => {
    if (transientRef.current) return;
    transientRef.current = currentRef.current;
  }, []);

  const cancelTransform = useCallback(() => {
    const before = transientRef.current;
    transientRef.current = null;
    if (!before) return;
    applySnapshot(before, true);
  }, [applySnapshot]);

  const removeImage = useCallback(
    (id: string) => {
      commitTransform();
      const nextImages = currentRef.current.images.filter(image => image.id !== id);
      if (nextImages.length === currentRef.current.images.length) return;
      const nextSelectedId = currentRef.current.selectedId === id ? null : currentRef.current.selectedId;
      const token = referenceImageLayerToken(id);
      commitSnapshot({
        images: nextImages,
        selectedId: nextSelectedId,
        layerOrder: (currentRef.current.layerOrder ?? []).filter(entry => entry !== token)
      });
    },
    [commitSnapshot, commitTransform]
  );

  const toggleImageVisibility = useCallback(
    (id: string) => {
      commitTransform();
      const image = currentRef.current.images.find(item => item.id === id);
      if (!image) return;
      commitSnapshot({
        images: currentRef.current.images.map(item => (item.id === id ? { ...item, visible: !item.visible } : item)),
        selectedId: currentRef.current.selectedId,
        layerOrder: currentRef.current.layerOrder
      });
    },
    [commitSnapshot, commitTransform]
  );

  const clear = useCallback(() => {
    const nextGeneration = urlOwner.prepareClear();
    transientRef.current = null;
    applySnapshot({ images: [], selectedId: null, layerOrder: EMPTY_LAYER_ORDER });
    setClearGeneration(nextGeneration);
  }, [applySnapshot, urlOwner]);

  const syncRoleLayerOrder = useCallback(
    (roleLayerOrder: readonly string[]) => {
      const current = currentRef.current;
      if (current.images.length === 0) {
        if (current.layerOrder?.length) {
          commitSnapshot({ ...current, layerOrder: EMPTY_LAYER_ORDER }, false);
        }
        return;
      }
      const nextOrder = reconcileReferenceImageLayerOrder(current.layerOrder ?? [], roleLayerOrder, new Set(current.images.map(image => image.id)));
      if (sameReferenceImageSnapshot(current, { ...current, layerOrder: nextOrder })) return;
      commitSnapshot({ ...current, layerOrder: nextOrder }, false);
    },
    [commitSnapshot]
  );

  const reorderImage = useCallback(
    (id: string, targetToken: string, placement: 'before' | 'after' = 'before') => {
      commitTransform();
      const order = reorderReferenceImageLayerOrder(currentRef.current.layerOrder ?? [], id, targetToken, placement);
      if (!order) return false;
      return commitSnapshot({ ...currentRef.current, layerOrder: order });
    },
    [commitSnapshot, commitTransform]
  );

  const selectedImage = useMemo(() => images.find(image => image.id === selectedId) ?? null, [images, selectedId]);

  return useMemo(
    () => ({
      images,
      layerOrder,
      selectedId,
      selectedImage,
      applySnapshot,
      selectImage,
      addImageFile,
      updateImage,
      beginTransform,
      commitTransform,
      cancelTransform,
      removeImage,
      toggleImageVisibility,
      clear,
      syncRoleLayerOrder,
      reorderImage
    }),
    [
      addImageFile,
      applySnapshot,
      beginTransform,
      cancelTransform,
      clear,
      commitTransform,
      images,
      layerOrder,
      removeImage,
      reorderImage,
      selectImage,
      selectedId,
      selectedImage,
      syncRoleLayerOrder,
      toggleImageVisibility,
      updateImage
    ]
  );
}

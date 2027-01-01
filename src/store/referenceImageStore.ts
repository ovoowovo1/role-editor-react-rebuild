import { createStore } from 'zustand/vanilla';
import { DEFAULT_POSITION_RANGE } from '../constants/editor';
import { t } from '../i18n';
import {
  createReferenceImageLayer,
  isReferenceImageFile,
  patchReferenceImageLayer,
  type ReferenceImageHistorySnapshot,
  reconcileReferenceImageLayerOrder,
  reorderReferenceImageLayerOrder,
  sameReferenceImageSnapshot
} from '../lib/editor/referenceImageModel';
import { createReferenceImageUrlOwner } from '../lib/editor/referenceImageUrlResources';
import { type ReferenceImageLayer, type ReferenceImageTransformPatch, referenceImageLayerToken } from '../types/referenceImage';
import type { GlobalHistoryController } from './historyStore';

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

export interface ReferenceImageStoreState {
  images: ReferenceImageLayer[];
  layerOrder: string[];
  selectedId: string | null;
  selectedImage: ReferenceImageLayer | null;
  clearGeneration: number;
  submittedUrls: string[];
  urlOwner: ReturnType<typeof createReferenceImageUrlOwner>;
  getTransientImages(): readonly ReferenceImageLayer[];
  consumeSubmittedUrls(committed: ReadonlySet<string>): void;
  applySnapshot(next: ReferenceImageHistorySnapshot, preserveLayerOrder?: boolean): void;
  selectImage(id: string | null): void;
  addImageFile(file: File): Promise<string | null>;
  updateImage(id: string, patch: ReferenceImageTransformPatch, commit?: boolean): void;
  beginTransform(): void;
  commitTransform(): void;
  cancelTransform(): void;
  removeImage(id: string): void;
  toggleImageVisibility(id: string): void;
  clear(): void;
  syncRoleLayerOrder(roleLayerOrder: readonly string[]): void;
  reorderImage(id: string, targetToken: string, placement?: 'before' | 'after'): boolean;
}

export function createReferenceImageStore(getPositionRange: () => number, getHistory: () => GlobalHistoryController) {
  const urlOwner = createReferenceImageUrlOwner();
  let transient: ReferenceImageHistorySnapshot | null = null;

  return createStore<ReferenceImageStoreState>((set, get) => {
    const snapshotOf = (): ReferenceImageHistorySnapshot => {
      const { images, selectedId, layerOrder } = get();
      return { images, selectedId, layerOrder };
    };

    const applySnapshot = (next: ReferenceImageHistorySnapshot, preserveLayerOrder = false) => {
      const current = snapshotOf();
      const snapshot = preserveLayerOrder ? { ...next, layerOrder: current.layerOrder } : next;
      const order = snapshot.layerOrder ?? EMPTY_LAYER_ORDER;
      set({
        images: snapshot.images,
        selectedId: snapshot.selectedId,
        layerOrder: order,
        selectedImage: snapshot.images.find(img => img.id === snapshot.selectedId) ?? null
      });
    };

    const commitSnapshot = (next: ReferenceImageHistorySnapshot, record = true) => {
      const previous = snapshotOf();
      if (sameReferenceImageSnapshot(previous, next)) return false;
      if (record) {
        getHistory().push({
          domain: 'reference-image',
          before: previous,
          after: next,
          preserveLayerOrder: previous.layerOrder === next.layerOrder
        });
      }
      applySnapshot(next);
      return true;
    };

    const commitTransform = () => {
      const before = transient;
      transient = null;
      if (!before) return;
      const current = snapshotOf();
      const previous = { ...before, layerOrder: current.layerOrder };
      if (sameReferenceImageSnapshot(previous, current)) return;
      getHistory().push({
        domain: 'reference-image',
        before: previous,
        after: current,
        preserveLayerOrder: true
      });
    };

    return {
      images: [],
      layerOrder: EMPTY_LAYER_ORDER,
      selectedId: null,
      selectedImage: null,
      clearGeneration: 0,
      submittedUrls: [],
      urlOwner,
      getTransientImages: () => transient?.images ?? [],
      consumeSubmittedUrls: committed => {
        if (!committed.size) return;
        set(state => {
          const remaining = state.submittedUrls.filter(src => !committed.has(src));
          return remaining.length === state.submittedUrls.length ? state : { submittedUrls: remaining };
        });
      },
      applySnapshot,
      selectImage: id => {
        const state = get();
        if (state.selectedId === id) return;
        set({ selectedId: id, selectedImage: state.images.find(img => img.id === id) ?? null });
      },
      addImageFile: async file => {
        if (!isReferenceImageFile(file)) throw new Error(t('extra.error.referenceImageType'));
        const src = URL.createObjectURL(file);
        const signal = urlOwner.begin(src);
        try {
          const { width, height } = await loadImageSize(src, signal);
          if (signal.aborted) throw signal.reason;
          commitTransform();
          const current = snapshotOf();
          const layer = createReferenceImageLayer(file.name, src, width, height, getPositionRange() || DEFAULT_POSITION_RANGE);
          const next = {
            images: [...current.images, layer],
            selectedId: layer.id,
            layerOrder: [...(current.layerOrder ?? []), referenceImageLayerToken(layer.id)]
          };
          urlOwner.submit(src);
          commitSnapshot(next);
          set(state => ({ submittedUrls: [...state.submittedUrls, src] }));
          return layer.id;
        } catch (error) {
          const cancelled = signal.aborted;
          urlOwner.fail(src);
          if (cancelled) return null;
          throw error;
        }
      },
      updateImage: (id, patch, commit = true) => {
        if (commit) commitTransform();
        const current = snapshotOf();
        const range = getPositionRange() || DEFAULT_POSITION_RANGE;
        const nextImages = current.images.map(image => (image.id === id ? patchReferenceImageLayer(image, patch, range) : image));
        const next = { images: nextImages, selectedId: current.selectedId, layerOrder: current.layerOrder };
        if (!commit) {
          if (!transient) transient = current;
          commitSnapshot(next, false);
          return;
        }
        commitSnapshot(next);
      },
      beginTransform: () => {
        if (transient) return;
        transient = snapshotOf();
      },
      commitTransform,
      cancelTransform: () => {
        const before = transient;
        transient = null;
        if (!before) return;
        applySnapshot(before, true);
      },
      removeImage: id => {
        commitTransform();
        const current = snapshotOf();
        const nextImages = current.images.filter(image => image.id !== id);
        if (nextImages.length === current.images.length) return;
        const nextSelectedId = current.selectedId === id ? null : current.selectedId;
        const token = referenceImageLayerToken(id);
        commitSnapshot({
          images: nextImages,
          selectedId: nextSelectedId,
          layerOrder: (current.layerOrder ?? []).filter(entry => entry !== token)
        });
      },
      toggleImageVisibility: id => {
        commitTransform();
        const current = snapshotOf();
        const image = current.images.find(item => item.id === id);
        if (!image) return;
        commitSnapshot({
          images: current.images.map(item => (item.id === id ? { ...item, visible: !item.visible } : item)),
          selectedId: current.selectedId,
          layerOrder: current.layerOrder
        });
      },
      clear: () => {
        const nextGeneration = urlOwner.prepareClear();
        transient = null;
        applySnapshot({ images: [], selectedId: null, layerOrder: EMPTY_LAYER_ORDER });
        set({ clearGeneration: nextGeneration });
      },
      syncRoleLayerOrder: roleLayerOrder => {
        const current = snapshotOf();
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
      reorderImage: (id, targetToken, placement = 'before') => {
        commitTransform();
        const current = snapshotOf();
        const order = reorderReferenceImageLayerOrder(current.layerOrder ?? [], id, targetToken, placement);
        if (!order) return false;
        return commitSnapshot({ ...current, layerOrder: order });
      }
    };
  });
}

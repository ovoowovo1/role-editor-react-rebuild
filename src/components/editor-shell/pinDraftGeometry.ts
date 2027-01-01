import { getActiveDumpIndex, getDumpDrafts, withDumpDrafts, type BlackAreaFillDraft } from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';

export function samePinGeometry(a: PinOutlineDraft, b: PinOutlineDraft): boolean {
  if (a.pins.length !== b.pins.length) return false;
  for (let i = 0; i < a.pins.length; i += 1) {
    const pa = a.pins[i];
    const pb = b.pins[i];
    if (pa.id !== pb.id || pa.x !== pb.x || pa.y !== pb.y) return false;
  }
  const keysA = Object.keys(a.edgesByPinId);
  const keysB = Object.keys(b.edgesByPinId);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const ea = a.edgesByPinId[key];
    const eb = b.edgesByPinId[key];
    if (!eb) return false;
    if (
      ea.mode !== eb.mode ||
      ea.controlX !== eb.controlX ||
      ea.controlY !== eb.controlY ||
      ea.formula !== eb.formula
    ) {
      return false;
    }
  }
  return true;
}

export function sameBlackAreaFillGeometry(a: BlackAreaFillDraft, b: BlackAreaFillDraft): boolean {
  if (!samePinGeometry(a.target, b.target)) return false;
  const dumpsA = getDumpDrafts(a);
  const dumpsB = getDumpDrafts(b);
  if (dumpsA.length !== dumpsB.length) return false;
  for (let i = 0; i < dumpsA.length; i += 1) {
    if (!samePinGeometry(dumpsA[i], dumpsB[i])) return false;
  }
  return true;
}

export function removeSelectedPinFromDraft(draft: PinOutlineDraft): PinOutlineDraft | null {
  const targetId = draft.selectedPinId ?? draft.pins[draft.pins.length - 1]?.id;
  if (!targetId) return null;
  const pins = draft.pins.filter((pin) => pin.id !== targetId);
  const edgesByPinId = { ...draft.edgesByPinId };
  delete edgesByPinId[targetId];
  return {
    pins,
    edgesByPinId,
    selectedPinId: pins[pins.length - 1]?.id ?? null,
    selectedEdgePinId: draft.selectedEdgePinId === targetId ? (pins[0]?.id ?? null) : draft.selectedEdgePinId
  };
}

export function updateActiveZoneDraft(
  draft: BlackAreaFillDraft,
  next: PinOutlineDraft,
  zone = draft.activeZone
): BlackAreaFillDraft {
  if (zone === 'target') return { ...draft, target: next };
  const dumps = getDumpDrafts(draft).slice();
  const index = getActiveDumpIndex(draft);
  dumps[index] = next;
  return withDumpDrafts(draft, dumps, index);
}

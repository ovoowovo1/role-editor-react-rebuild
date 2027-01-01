import type { BlackAreaFillDraft, BlackAreaFillStagePreview } from '../../types/blackAreaFill';
import { getActiveDumpIndex, getDumpDrafts } from '../../types/blackAreaFill';
import type { RoleDocument } from '../../types/role';
import type { Vec2 } from '../conversion/pinOutlineGeometry';
import { validateDumpsInsideTarget } from '../conversion/blackAreaFillGeometry';
import { replaceDecorationGroupBatchIntoRole } from './editorImportMerge';
import { settingsForScope, type InsertDraftSettings } from './editorInsertSettings';
import type { PinOutlineSecondaryOverlay, PinOutlineVisualTheme } from '../../components/character-stage/types';

export interface BlackAreaFillStageOverlayConfig {
  theme: PinOutlineVisualTheme;
  secondaryOverlay: PinOutlineSecondaryOverlay | null;
  constrainPolygon: readonly Vec2[] | null;
  outOfBoundsPinIds: ReadonlySet<string> | undefined;
  outOfBoundsEdgePinIds: ReadonlySet<string> | undefined;
}

export function buildBlackAreaFillStageOverlay(
  blackFillActive: boolean,
  draft: BlackAreaFillDraft
): BlackAreaFillStageOverlayConfig {
  if (!blackFillActive) {
    return {
      theme: 'outline',
      secondaryOverlay: null,
      constrainPolygon: null,
      outOfBoundsPinIds: undefined,
      outOfBoundsEdgePinIds: undefined
    };
  }
  const dumpDrafts = getDumpDrafts(draft);
  const activeDumpIndex = getActiveDumpIndex(draft);
  const multiContainment = validateDumpsInsideTarget(draft.target, dumpDrafts);
  const activeDumpContainment = multiContainment.dumpResults[activeDumpIndex];
  const editingDumpZone = draft.activeZone === 'dump';
  const theme: PinOutlineVisualTheme = editingDumpZone ? 'blackDump' : 'blackTarget';

  let secondaryOverlay: PinOutlineSecondaryOverlay | null = null;
  if (editingDumpZone) {
    const otherDumps = dumpDrafts
      .map((d, i) => ({ d, i }))
      .filter(({ d, i }) => i !== activeDumpIndex && d.pins.length > 0)
      .map(({ d, i }) => ({
        draft: d,
        theme: 'blackDump' as const,
        outOfBoundsPinIds: multiContainment.dumpResults[i]?.outOfBoundsPinIds,
        outOfBoundsEdgePinIds: multiContainment.dumpResults[i]?.outOfBoundsEdgePinIds
      }));
    secondaryOverlay = {
      draft: draft.target,
      theme: 'blackTarget',
      extraOverlays: otherDumps
    };
  } else {
    const nonEmptyDumps = dumpDrafts
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d.pins.length > 0)
      .map(({ d, i }) => ({
        draft: d,
        theme: 'blackDump' as const,
        outOfBoundsPinIds: multiContainment.dumpResults[i]?.outOfBoundsPinIds,
        outOfBoundsEdgePinIds: multiContainment.dumpResults[i]?.outOfBoundsEdgePinIds
      }));
    if (nonEmptyDumps.length > 0) {
      const [first, ...rest] = nonEmptyDumps;
      secondaryOverlay = { ...first, extraOverlays: rest };
    }
  }

  return {
    theme,
    secondaryOverlay,
    constrainPolygon: editingDumpZone
      ? (multiContainment.targetClosed ? multiContainment.targetPolygon : [])
      : null,
    outOfBoundsPinIds: editingDumpZone ? activeDumpContainment?.outOfBoundsPinIds : undefined,
    outOfBoundsEdgePinIds: editingDumpZone ? activeDumpContainment?.outOfBoundsEdgePinIds : undefined
  };
}

export function applyBlackAreaFillPreviewToRole(
  baseRole: RoleDocument,
  preview: BlackAreaFillStagePreview | null,
  insertDraftSettings: InsertDraftSettings
): RoleDocument {
  if (!preview || preview.decorations.length === 0) return baseRole;
  return (
    replaceDecorationGroupBatchIntoRole(
      baseRole,
      preview.hideGroupId,
      preview.decorations,
      '',
      settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch)
    )?.role ?? baseRole
  );
}

import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useAsyncRunGuard } from '../../hooks/useAsyncRunGuard';
import { t, useLocale } from '../../i18n';
import { type BrushFillConversionResult, type BrushFillMask, type BrushFillSource, convertBrushFillToDecos } from '../../lib/conversion/brushFillToDeco';
import type { ImageToDecoConversionOptions } from '../../lib/conversion/imageToDeco';
import type { DecorationLayer, PartOption } from '../../types/role';
import { type BrushFillSourceMode, brushResultStats } from './extraPanelModels';

export function useExtraBrushConversion({
  decoOptions,
  brushFillMask,
  options,
  groupName,
  onInsert,
  onStatus,
  onError
}: {
  decoOptions: PartOption[];
  brushFillMask: BrushFillMask;
  options: ImageToDecoConversionOptions;
  groupName: string;
  onInsert(decorations: DecorationLayer[], groupName: string): number;
  onStatus(message: string): void;
  onError(message: string | null): void;
}) {
  useLocale();
  const [brushResult, setBrushResult] = useState<BrushFillConversionResult | null>(null);
  const [brushSourceMode, setBrushSourceMode] = useState<BrushFillSourceMode>('color');
  const [brushColor, setBrushColor] = useState('#35d0ff');
  const [brushDecoId, setBrushDecoId] = useState('');
  const [brushFilling, setBrushFilling] = useState(false);

  useEffect(() => {
    if (brushDecoId && decoOptions.some(option => option.id === brushDecoId)) return;
    setBrushDecoId(decoOptions[0]?.id ?? '');
  }, [brushDecoId, decoOptions]);

  const hasBrushRange = brushFillMask.points.length > 0;
  const canBrushFill = Boolean(hasBrushRange && !brushFilling && decoOptions.length && (brushSourceMode === 'color' || brushDecoId));
  const brushSummary = brushResultStats(brushResult, brushFillMask.points.length, t);

  const runGuard = useAsyncRunGuard();

  const clearBrushResult = useCallback(() => {
    runGuard.cancel();
    setBrushFilling(false);
    setBrushResult(null);
  }, [runGuard]);

  useLayoutEffect(() => {
    if (!hasBrushRange) clearBrushResult();
  }, [clearBrushResult, hasBrushRange]);

  const fillBrushRange = async () => {
    const seq = runGuard.begin();
    const isStale = () => !runGuard.isCurrent(seq);
    setBrushFilling(true);
    onError(null);
    setBrushResult(null);

    try {
      const source: BrushFillSource = brushSourceMode === 'color' ? { type: 'color', color: brushColor } : { type: 'deco', assetId: brushDecoId };
      const converted = await convertBrushFillToDecos(brushFillMask, source, decoOptions, options);
      if (isStale()) return;
      setBrushResult(converted);
      if (!converted.decorations.length) {
        onStatus(t('status.brushFillEmpty'));
        return;
      }
      const insertedCount = onInsert(converted.decorations, groupName.trim() || t('extra.brush.groupName'));
      onStatus(t('status.brushFillInserted', { count: insertedCount }));
    } catch (brushError) {
      if (isStale()) return;
      const message = brushError instanceof Error ? brushError.message : String(brushError);
      onError(message);
      onStatus(t('status.brushFillFailed', { message }));
    } finally {
      if (!isStale()) setBrushFilling(false);
    }
  };

  const changeBrushSourceMode = (mode: BrushFillSourceMode) => {
    setBrushSourceMode(mode);
    clearBrushResult();
  };

  const changeBrushColor = (color: string) => {
    setBrushColor(color);
    clearBrushResult();
  };

  const changeBrushDecoId = (id: string) => {
    setBrushDecoId(id);
    clearBrushResult();
  };

  return {
    brushSummary,
    brushSourceMode,
    brushColor,
    brushDecoId,
    brushFilling,
    brushResultWarnings: brushResult?.warnings,
    hasBrushRange,
    canBrushFill,
    fillBrushRange,
    clearBrushResult,
    changeBrushSourceMode,
    changeBrushColor,
    changeBrushDecoId
  };
}

import { useState } from 'react';
import { t } from '../../i18n';
import { DEFAULT_BLACK_AREA_FILL_OPTIONS } from '../../types/blackAreaFill';

export function useBlackAreaFillSettings(whiteCamp: 'third' | 'royal' | undefined, onCompactDropBudgetChange: (ratio: number) => void) {
  const [blackThreshold, setBlackThreshold] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.blackThreshold);
  const [targetCoveragePercent, setTargetCoveragePercent] = useState(100);
  const [minDecoScale, setMinDecoScale] = useState(0.05);
  const [maxLeakPercent, setMaxLeakPercent] = useState(0.02);
  const [stallCompactMinutes, setStallCompactMinutes] = useState(5);
  const [compactMaxDropPercent, setCompactMaxDropPercent] = useState(0);
  const [minLayerGainCells, setMinLayerGainCells] = useState(256);
  const [preferredLayerCount, setPreferredLayerCount] = useState(DEFAULT_BLACK_AREA_FILL_OPTIONS.preferredLayerCount);
  const [unlimitedBudget, setUnlimitedBudget] = useState(true);
  const [syncStagePreview, setSyncStagePreview] = useState(true);
  const [concentrateCyan, setConcentrateCyan] = useState(true);
  const [whiteLimit, setWhiteLimit] = useState('500');
  const [whiteUnlimited, setWhiteUnlimited] = useState(false);
  const [strictLimit, setStrictLimit] = useState(true);
  const [gapPatchRounds, setGapPatchRounds] = useState(6);
  const [gapPatchSamples, setGapPatchSamples] = useState(120);
  const [gapPatchMaterials, setGapPatchMaterials] = useState(10);
  const [beamWidth, setBeamWidth] = useState(4);
  const [beamCandidates, setBeamCandidates] = useState(4);
  const [refineResolution, setRefineResolution] = useState(180);
  const [groupName, setGroupName] = useState(() => t('extra.blackAreaFill.defaultGroupName'));

  const whiteCap = whiteUnlimited ? undefined : Number(whiteLimit);
  const validWhiteCap = whiteCap === undefined || (Number.isSafeInteger(whiteCap) && whiteCap >= 1);
  const requestedLayers = whiteCamp ? (whiteCap ?? Infinity) : unlimitedBudget ? Infinity : preferredLayerCount;

  const handleCompactMaxDropPercentChange = (next: number) => {
    setCompactMaxDropPercent(next);
    onCompactDropBudgetChange(next / 100);
  };

  return {
    whiteCap,
    requestedLayers,
    settings: {
      blackThreshold,
      setBlackThreshold,
      targetCoveragePercent,
      setTargetCoveragePercent,
      minDecoScale,
      setMinDecoScale,
      maxLeakPercent,
      setMaxLeakPercent,
      stallCompactMinutes,
      setStallCompactMinutes,
      compactMaxDropPercent,
      handleCompactMaxDropPercentChange,
      minLayerGainCells,
      setMinLayerGainCells,
      preferredLayerCount,
      setPreferredLayerCount,
      unlimitedBudget,
      setUnlimitedBudget,
      syncStagePreview,
      setSyncStagePreview,
      concentrateCyan,
      setConcentrateCyan,
      whiteLimit,
      setWhiteLimit,
      whiteUnlimited,
      setWhiteUnlimited,
      validWhiteCap,
      strictLimit,
      setStrictLimit,
      gapPatchRounds,
      setGapPatchRounds,
      gapPatchSamples,
      setGapPatchSamples,
      gapPatchMaterials,
      setGapPatchMaterials,
      beamWidth,
      setBeamWidth,
      beamCandidates,
      setBeamCandidates,
      refineResolution,
      setRefineResolution,
      groupName,
      setGroupName
    }
  };
}

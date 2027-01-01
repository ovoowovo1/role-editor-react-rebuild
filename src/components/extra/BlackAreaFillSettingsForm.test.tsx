// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlackAreaFillSettingsForm } from './BlackAreaFillSettingsForm';

afterEach(cleanup);

function makeSettings() {
  return {
    blackThreshold: 16,
    setBlackThreshold: vi.fn(),
    targetCoveragePercent: 99,
    setTargetCoveragePercent: vi.fn(),
    minDecoScale: 0.05,
    setMinDecoScale: vi.fn(),
    maxLeakPercent: 0,
    setMaxLeakPercent: vi.fn(),
    stallCompactMinutes: 5,
    setStallCompactMinutes: vi.fn(),
    compactMaxDropPercent: 0,
    handleCompactMaxDropPercentChange: vi.fn(),
    minLayerGainCells: 0,
    setMinLayerGainCells: vi.fn(),
    preferredLayerCount: 60,
    setPreferredLayerCount: vi.fn(),
    unlimitedBudget: false,
    setUnlimitedBudget: vi.fn(),
    syncStagePreview: true,
    setSyncStagePreview: vi.fn(),
    concentrateCyan: false,
    setConcentrateCyan: vi.fn(),
    whiteLimit: '40',
    setWhiteLimit: vi.fn(),
    whiteUnlimited: false,
    setWhiteUnlimited: vi.fn(),
    validWhiteCap: true,
    strictLimit: false,
    setStrictLimit: vi.fn(),
    gapPatchRounds: 2,
    setGapPatchRounds: vi.fn(),
    gapPatchSamples: 800,
    setGapPatchSamples: vi.fn(),
    gapPatchMaterials: 8,
    setGapPatchMaterials: vi.fn(),
    beamWidth: 6,
    setBeamWidth: vi.fn(),
    beamCandidates: 24,
    setBeamCandidates: vi.fn(),
    refineResolution: 180,
    setRefineResolution: vi.fn(),
    groupName: 'Black Fill',
    setGroupName: vi.fn()
  };
}

describe('BlackAreaFillSettingsForm', () => {
  it('renders settings controls and updates target coverage on slider change', () => {
    const settings = makeSettings();
    render(<BlackAreaFillSettingsForm idPrefix="bf" whiteCamp={undefined} running={false} settings={settings} />);

    fireEvent.change(screen.getByTestId('black-fill-target-coverage'), { target: { value: '95' } });
    expect(settings.setTargetCoveragePercent).toHaveBeenCalledWith(95);
  });
});

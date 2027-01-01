import type {
  PrecisionControlMode,
  PrecisionInput,
  PrecisionOutput,
  PrecisionProgress
} from '../../../workers/precisionWorkerProtocol';
import type { BlackFillV2Result, PrecisionStats } from './types';

export class PrecisionControlState {
  pending: BlackFillV2Result | undefined = undefined;
  userMode: PrecisionControlMode = 'coverage';
  modeChanged = false;
  requestedModeRevision = 0;
  appliedModeRevision = 0;
  paused = false;
  autoCompacted = false;
  liveCompactDropRatio: number | null = null;
  compactBudgetChanged = false;

  private pauseWake: (() => void) | null = null;
  private yieldChannel: MessageChannel | undefined = undefined;
  private resolveYield: (() => void) | undefined = undefined;

  constructor(private readonly postOutput: (output: PrecisionOutput, transfer?: Transferable[]) => void) {}

  reset(initialMode?: PrecisionControlMode): void {
    this.pending = undefined;
    this.userMode = initialMode ?? 'coverage';
    this.modeChanged = false;
    this.requestedModeRevision = 0;
    this.appliedModeRevision = 0;
    this.paused = false;
    this.pauseWake = null;
    this.autoCompacted = false;
    this.liveCompactDropRatio = null;
    this.compactBudgetChanged = false;
    this.yieldChannel = undefined;
    this.resolveYield = undefined;
  }

  enableMessageChannelYield(): void {
    if (typeof MessageChannel !== 'function') return;
    this.yieldChannel = new MessageChannel();
    this.yieldChannel.port1.onmessage = () => {
      const resolve = this.resolveYield;
      this.resolveYield = undefined;
      resolve?.();
    };
  }

  handleControlMessage(data: Exclude<PrecisionInput, { request: unknown }>): void {
    if ('candidate' in data) {
      this.pending = data.candidate;
    } else if (data.control === 'setMode') {
      this.userMode = data.mode;
      this.requestedModeRevision = data.revision;
      this.modeChanged = true;
      if (data.mode === 'coverage') {
        this.autoCompacted = false;
      }
    } else if (data.control === 'setCompactDropBudget') {
      this.liveCompactDropRatio = Math.max(0, data.maxDropRatio);
      this.compactBudgetChanged = true;
    } else if (data.control === 'pause') {
      this.paused = true;
    } else if (data.control === 'resume') {
      if (this.paused) {
        this.paused = false;
        const wake = this.pauseWake;
        this.pauseWake = null;
        wake?.();
      }
    }
  }

  report(progress: PrecisionProgress): void {
    this.postOutput({ ...progress, revision: this.appliedModeRevision });
  }

  reportError(error: unknown): void {
    this.postOutput({ error: String(error) });
  }

  async pauseAtCheckpoint(stats: PrecisionStats, onResumed?: (now: number) => void): Promise<void> {
    if (!this.paused) return;
    stats.paused = true;
    this.report({ stats: { ...stats } });
    while (this.paused) {
      await new Promise<void>((resolve) => {
        this.pauseWake = resolve;
      });
    }
    stats.paused = false;
    const now = performance.now();
    onResumed?.(now);
    this.report({ stats: { ...stats } });
  }

  async yieldAndCheckPause(stats: PrecisionStats, onResumed?: (now: number) => void): Promise<void> {
    await new Promise<void>((resolve) => {
      if (this.yieldChannel) {
        this.resolveYield = resolve;
        this.yieldChannel.port2.postMessage(null);
      } else {
        setTimeout(resolve, 0);
      }
    });
    if (this.paused) {
      await this.pauseAtCheckpoint(stats, onResumed);
    }
  }
}

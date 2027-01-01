const PRESENCE_THROTTLE_MS = 33;
const CONGESTION_HIGH_WATER_BYTES = 65_536;
const CONGESTION_LOW_WATER_BYTES = 16_384;

/**
 * Coordinates outbound presence frame throttling and WebSocket send-buffer
 * backpressure hysteresis so live motion updates degrade smoothly under load.
 */
export class PresenceThrottle {
  private lastSend = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private congested = false;

  get isArmed(): boolean {
    return this.timer !== null;
  }

  isWithinWindow(): boolean {
    return performance.now() - this.lastSend < PRESENCE_THROTTLE_MS;
  }

  updateCongestion(bufferedAmount: number): boolean {
    this.congested = this.congested
      ? bufferedAmount >= CONGESTION_LOW_WATER_BYTES
      : bufferedAmount > CONGESTION_HIGH_WATER_BYTES;
    return this.congested;
  }

  markSent(): void {
    this.lastSend = performance.now();
  }

  arm(onReady: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      onReady();
    }, PRESENCE_THROTTLE_MS);
  }

  clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.clearTimer();
    this.congested = false;
  }
}

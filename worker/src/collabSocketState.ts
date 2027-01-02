import type { RoomTokenRole } from './roomAuth';

export interface SocketRateBucket {
  tokens: number;
  lastRefillAt: number;
}

export interface SocketFlags {
  authed: boolean;
  liveBatch: boolean;
  compactTransform: boolean;
}

export interface SocketAttachment {
  authed: boolean;
  role?: RoomTokenRole;
  clientKey?: string;
  liveBatch?: boolean;
  compactTransform?: boolean;
  failedAuthAttempts?: number;
  clientClocks: Record<string, number>;
}

export function readSocketFlags(ws: WebSocket): SocketFlags {
  const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
  return {
    authed: Boolean(raw?.authed),
    liveBatch: raw?.liveBatch === true,
    compactTransform: raw?.compactTransform === true
  };
}

export function readAttachment(ws: WebSocket): SocketAttachment {
  const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
  const rawClocks = raw?.clientClocks && typeof raw.clientClocks === 'object' ? raw.clientClocks : {};
  const clientClocks: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawClocks)) {
    if (typeof v === 'number' && Number.isFinite(v)) clientClocks[k] = v;
  }
  const failedAuthAttempts =
    typeof raw?.failedAuthAttempts === 'number' && Number.isFinite(raw.failedAuthAttempts) ? Math.max(0, Math.floor(raw.failedAuthAttempts)) : 0;
  return {
    authed: Boolean(raw?.authed),
    ...(raw?.role === 'host' || raw?.role === 'editor' ? { role: raw.role } : {}),
    ...(typeof raw?.clientKey === 'string' && raw.clientKey ? { clientKey: raw.clientKey } : {}),
    liveBatch: raw?.liveBatch === true,
    compactTransform: raw?.compactTransform === true,
    ...(failedAuthAttempts > 0 ? { failedAuthAttempts } : {}),
    clientClocks
  };
}

export function writeAttachment(ws: WebSocket, next: SocketAttachment): void {
  ws.serializeAttachment(next);
}

export class SocketRateLimiter {
  private readonly buckets = new WeakMap<WebSocket, SocketRateBucket>();

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number
  ) {}

  consume(ws: WebSocket, now = Date.now()): boolean {
    let bucket = this.buckets.get(ws);
    if (!bucket) {
      bucket = { tokens: this.burst, lastRefillAt: now };
      this.buckets.set(ws, bucket);
    }
    const elapsedSec = Math.max(0, (now - bucket.lastRefillAt) / 1000);
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.ratePerSec);
    bucket.lastRefillAt = now;
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }
}

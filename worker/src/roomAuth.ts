import { MAX_ROOM_PASSWORD_LENGTH } from '../../src/lib/collab/collabFrameProtocol';
import { generateSecureToken, sha256Hex, verifyRoomPassword } from './collabProtocol';

const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROOM_TOKENS = 256;
export const MAX_FAILED_WS_AUTH_ATTEMPTS = 10;
export const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_BASE_MS = 30_000;
const LOCKOUT_MAX_MS = 15 * 60 * 1000;

export type RoomTokenRole = 'host' | 'editor';

export type RoomMetaRow = {
  password_salt: string | null;
  password_hash: string | null;
  created_at: number;
  updated_at: number;
};

type TokenRow = {
  role: string;
  expires_at: number;
  revoked_at: number | null;
};

type AuthFailureRow = {
  fail_count: number;
  locked_until: number;
};

export type AuthenticateRoomResult = { ok: true; authToken: string; role: RoomTokenRole } | { ok: false; lockedUntil?: number; retryAfterSeconds?: number };

export class CollabRoomAuth {
  constructor(private readonly sql: SqlStorage) {}

  getRoomMeta(): RoomMetaRow | null {
    const rows = this.sql.exec<RoomMetaRow>('SELECT password_salt, password_hash, created_at, updated_at FROM room_meta WHERE id = 1').toArray();
    return rows[0] ?? null;
  }

  insertRoomMeta(salt: string | null, hash: string | null, now: number): void {
    this.sql.exec('INSERT INTO room_meta (id, password_salt, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)', salt, hash, now, now);
  }

  async issueAuthToken(now = Date.now(), role: RoomTokenRole = 'editor'): Promise<string> {
    const token = generateSecureToken();
    const tokenHash = await sha256Hex(token);
    this.storeHashedToken(tokenHash, role, now);
    return token;
  }

  storeHashedToken(tokenHash: string, role: RoomTokenRole, now = Date.now()): void {
    const expiresAt = now + AUTH_TOKEN_TTL_MS;
    this.sql.exec('DELETE FROM room_tokens WHERE expires_at < ?', now);
    this.sql.exec('INSERT INTO room_tokens (token_hash, role, expires_at, revoked_at) VALUES (?, ?, ?, NULL)', tokenHash, role, expiresAt);
    this.sql.exec('DELETE FROM room_tokens WHERE token_hash NOT IN (SELECT token_hash FROM room_tokens ORDER BY expires_at DESC LIMIT ?)', MAX_ROOM_TOKENS);
  }

  async verifyAuthToken(token: string | undefined): Promise<{ ok: true; role: RoomTokenRole } | { ok: false }> {
    if (!token) return { ok: false };
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    const rows = this.sql.exec<TokenRow>('SELECT role, expires_at, revoked_at FROM room_tokens WHERE token_hash = ?', tokenHash).toArray();
    if (!rows.length) return { ok: false };
    const row = rows[0];
    if (row.revoked_at !== null || row.expires_at < now) {
      if (row.expires_at < now) {
        this.sql.exec('DELETE FROM room_tokens WHERE token_hash = ?', tokenHash);
      }
      return { ok: false };
    }
    return { ok: true, role: row.role === 'host' ? 'host' : 'editor' };
  }

  async revokeAuthToken(token: string): Promise<void> {
    if (!token) return;
    const tokenHash = await sha256Hex(token);
    this.sql.exec('UPDATE room_tokens SET revoked_at = ? WHERE token_hash = ?', Date.now(), tokenHash);
  }

  revokeAllTokens(now = Date.now()): void {
    this.sql.exec('UPDATE room_tokens SET revoked_at = ? WHERE revoked_at IS NULL', now);
  }

  checkLockout(key: string, now = Date.now()): { locked: false } | { locked: true; lockedUntil: number; retryAfterSeconds: number } {
    const rows = this.sql.exec<AuthFailureRow>('SELECT fail_count, locked_until FROM auth_failures WHERE key = ?', key).toArray();
    if (!rows.length) return { locked: false };
    const { locked_until: lockedUntil } = rows[0];
    if (lockedUntil > now) {
      return {
        locked: true,
        lockedUntil,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - now) / 1000))
      };
    }
    return { locked: false };
  }

  recordAuthFailure(key: string, now = Date.now()): { failCount: number; lockedUntil: number; retryAfterSeconds: number } {
    const rows = this.sql.exec<AuthFailureRow>('SELECT fail_count, locked_until FROM auth_failures WHERE key = ?', key).toArray();
    const nextCount = (rows[0]?.fail_count ?? 0) + 1;
    let lockedUntil = 0;
    if (nextCount >= LOCKOUT_THRESHOLD) {
      const exponent = Math.min(nextCount - LOCKOUT_THRESHOLD, 6);
      const duration = Math.min(LOCKOUT_BASE_MS * 2 ** exponent, LOCKOUT_MAX_MS);
      lockedUntil = now + duration;
    }
    this.sql.exec('INSERT OR REPLACE INTO auth_failures (key, fail_count, locked_until, updated_at) VALUES (?, ?, ?, ?)', key, nextCount, lockedUntil, now);
    return {
      failCount: nextCount,
      lockedUntil,
      retryAfterSeconds: lockedUntil > now ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0
    };
  }

  clearAuthFailures(key: string): void {
    this.sql.exec('DELETE FROM auth_failures WHERE key = ?', key);
  }

  private async verifyPasswordWithLockout(
    meta: RoomMetaRow,
    password: string | undefined,
    clientKey: string,
    now: number
  ): Promise<{ ok: true } | { ok: false; locked: boolean; lockedUntil?: number; retryAfterSeconds?: number }> {
    const lock = this.checkLockout(clientKey, now);
    if (lock.locked) {
      return { ok: false, locked: true, lockedUntil: lock.lockedUntil, retryAfterSeconds: lock.retryAfterSeconds };
    }
    if (password && password.length <= MAX_ROOM_PASSWORD_LENGTH && meta.password_salt && meta.password_hash) {
      const valid = await verifyRoomPassword(password.trim(), meta.password_salt, meta.password_hash);
      if (valid) {
        this.clearAuthFailures(clientKey);
        return { ok: true };
      }
    }
    const failure = this.recordAuthFailure(clientKey, now);
    return failure.lockedUntil > now
      ? { ok: false, locked: true, lockedUntil: failure.lockedUntil, retryAfterSeconds: failure.retryAfterSeconds }
      : { ok: false, locked: false };
  }

  async authenticatePassword(password: string, clientKey = 'global'): Promise<AuthenticateRoomResult> {
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) return { ok: false };
    const now = Date.now();
    const lock = this.checkLockout(clientKey, now);
    if (lock.locked) {
      return { ok: false, lockedUntil: lock.lockedUntil, retryAfterSeconds: lock.retryAfterSeconds };
    }
    const meta = this.getRoomMeta();
    if (!meta) return { ok: false };
    if (!meta.password_hash || !meta.password_salt) {
      return { ok: true, authToken: await this.issueAuthToken(now, 'editor'), role: 'editor' };
    }
    const result = await this.verifyPasswordWithLockout(meta, password, clientKey, now);
    if (!result.ok) {
      return result.locked ? { ok: false, lockedUntil: result.lockedUntil, retryAfterSeconds: result.retryAfterSeconds } : { ok: false };
    }
    return { ok: true, authToken: await this.issueAuthToken(now, 'editor'), role: 'editor' };
  }

  async verifyControlAuth(
    meta: RoomMetaRow,
    token: string | undefined,
    password: string | undefined,
    clientKey = 'ws'
  ): Promise<{ ok: true; role: RoomTokenRole } | { ok: false; locked?: boolean; retryAfterSeconds?: number }> {
    if (!meta.password_hash) return { ok: true, role: 'editor' };
    const tokenResult = await this.verifyAuthToken(token);
    if (tokenResult.ok) return tokenResult;
    const result = await this.verifyPasswordWithLockout(meta, password, clientKey, Date.now());
    if (result.ok) return { ok: true, role: 'editor' };
    return result.locked ? { ok: false, locked: true, retryAfterSeconds: result.retryAfterSeconds } : { ok: false };
  }
}

import { MAX_ROOM_PASSWORD_LENGTH } from '../../src/lib/collab/collabFrameProtocol';
import {
  generateSecureToken,
  verifyRoomPassword
} from './collabProtocol';

const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROOM_TOKENS = 256;
export const MAX_FAILED_WS_AUTH_ATTEMPTS = 10;

export type RoomMetaRow = {
  password_salt: string | null;
  password_hash: string | null;
  created_at: number;
  updated_at: number;
};

type TokenRow = {
  expires_at: number;
};

export type AuthenticateRoomResult =
  | { ok: true; authToken: string }
  | { ok: false };

export class CollabRoomAuth {
  constructor(private readonly sql: SqlStorage) {}

  getRoomMeta(): RoomMetaRow | null {
    const rows = this.sql
      .exec<RoomMetaRow>('SELECT password_salt, password_hash, created_at, updated_at FROM room_meta WHERE id = 1')
      .toArray();
    return rows[0] ?? null;
  }

  insertRoomMeta(salt: string | null, hash: string | null, now: number): void {
    this.sql.exec(
      'INSERT INTO room_meta (id, password_salt, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)',
      salt,
      hash,
      now,
      now
    );
  }

  issueAuthToken(now = Date.now()): string {
    const token = generateSecureToken();
    const expiresAt = now + AUTH_TOKEN_TTL_MS;
    this.sql.exec('DELETE FROM room_tokens WHERE expires_at < ?', now);
    this.sql.exec('INSERT INTO room_tokens (token, expires_at) VALUES (?, ?)', token, expiresAt);
    this.sql.exec(
      'DELETE FROM room_tokens WHERE token NOT IN (SELECT token FROM room_tokens ORDER BY expires_at DESC LIMIT ?)',
      MAX_ROOM_TOKENS
    );
    return token;
  }

  verifyAuthToken(token: string | undefined): boolean {
    if (!token) return false;
    const now = Date.now();
    const rows = this.sql
      .exec<TokenRow>('SELECT expires_at FROM room_tokens WHERE token = ?', token)
      .toArray();
    if (!rows.length) return false;
    if (rows[0].expires_at < now) {
      this.sql.exec('DELETE FROM room_tokens WHERE token = ?', token);
      return false;
    }
    return true;
  }

  async authenticatePassword(password: string): Promise<AuthenticateRoomResult> {
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) return { ok: false };
    const meta = this.getRoomMeta();
    if (!meta) return { ok: false };
    if (!meta.password_hash || !meta.password_salt) {
      return { ok: true, authToken: this.issueAuthToken() };
    }
    const valid = await verifyRoomPassword(password.trim(), meta.password_salt, meta.password_hash);
    if (!valid) return { ok: false };
    return { ok: true, authToken: this.issueAuthToken() };
  }

  async verifyControlAuth(
    meta: RoomMetaRow,
    token: string | undefined,
    password: string | undefined
  ): Promise<boolean> {
    if (!meta.password_hash) return true;
    if (this.verifyAuthToken(token)) return true;
    if (
      password &&
      password.length <= MAX_ROOM_PASSWORD_LENGTH &&
      meta.password_salt &&
      meta.password_hash
    ) {
      return verifyRoomPassword(password.trim(), meta.password_salt, meta.password_hash);
    }
    return false;
  }
}

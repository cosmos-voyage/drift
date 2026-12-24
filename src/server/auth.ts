import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE_NAME = 'drift_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_FAILURES = 10;

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export interface RateLimitStatus {
  allowed: boolean;
  retryAfterSec: number;
}

export class AuthManager {
  private readonly passwordHash: Buffer | null;
  private readonly secret: string;
  private readonly failures = new Map<string, number[]>();

  constructor(accessPassword: string, sessionSecret: string) {
    this.passwordHash = accessPassword ? sha256(accessPassword) : null;
    this.secret = sessionSecret;
  }

  isEnabled(): boolean {
    return this.passwordHash !== null;
  }

  verifyPassword(candidate: string): boolean {
    if (!this.passwordHash) return true;
    const candidateHash = sha256(candidate);
    return crypto.timingSafeEqual(this.passwordHash, candidateHash);
  }

  private sign(payload: string): string {
    return crypto
      .createHmac('sha256', this.secret)
      .update(payload)
      .digest('base64url');
  }

  issueToken(now: number = Date.now()): string {
    const exp = String(now + SESSION_TTL_MS);
    const nonce = crypto.randomBytes(12).toString('base64url');
    const payload = `${exp}.${nonce}`;
    return `${payload}.${this.sign(payload)}`;
  }

  verifyToken(token: string | undefined, now: number = Date.now()): boolean {
    if (!token) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    if (!expStr || !nonce || !sig) return false;
    const exp = Number.parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp <= now) return false;
    const expected = this.sign(`${expStr}.${nonce}`);
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  parseCookie(
    cookieHeader: string | undefined,
    name: string,
  ): string | undefined {
    if (!cookieHeader) return undefined;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (key === name) {
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  isRequestAuthenticated(req: IncomingMessage): boolean {
    if (!this.isEnabled()) return true;
    const token = this.parseCookie(req.headers.cookie, SESSION_COOKIE_NAME);
    return this.verifyToken(token);
  }

  private pruneIp(ip: string, now: number): number[] {
    const list = (this.failures.get(ip) ?? []).filter(
      (ts) => now - ts < RATE_WINDOW_MS,
    );
    if (list.length === 0) {
      this.failures.delete(ip);
    } else {
      this.failures.set(ip, list);
    }
    return list;
  }

  checkRateLimit(ip: string, now: number = Date.now()): RateLimitStatus {
    const list = this.pruneIp(ip, now);
    if (list.length >= RATE_MAX_FAILURES) {
      const oldest = list[0] ?? now;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000),
      );
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip: string, now: number = Date.now()): void {
    const list = this.pruneIp(ip, now);
    list.push(now);
    this.failures.set(ip, list);
  }

  clearFailures(ip: string): void {
    this.failures.delete(ip);
  }
}

export function isSecureRequest(
  req: IncomingMessage,
  trustProxy: boolean,
): boolean {
  if (trustProxy) {
    const proto = req.headers['x-forwarded-proto'];
    const raw = Array.isArray(proto) ? proto[0] : proto;
    if (raw && raw.split(',')[0]?.trim().toLowerCase() === 'https') {
      return true;
    }
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';

export function normalizeIp(raw: string | undefined): string {
  if (!raw) return '127.0.0.1';
  let ip = raw.trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (ip.toLowerCase().startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (net.isIPv4(v4)) {
      return v4;
    }
  }
  if (net.isIP(ip) === 0) {
    return '0.0.0.0';
  }
  return ip.toLowerCase();
}

export function extractClientIp(
  req: IncomingMessage,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const rawXff = Array.isArray(xff) ? xff[0] : xff;
    if (rawXff && rawXff.trim() !== '') {
      const first = rawXff.split(',')[0]?.trim();
      if (first && net.isIP(first.replace(/%.*$/, '')) !== 0) {
        return normalizeIp(first);
      }
    }
    const xReal = req.headers['x-real-ip'];
    const rawReal = Array.isArray(xReal) ? xReal[0] : xReal;
    if (rawReal && rawReal.trim() !== '') {
      const candidate = rawReal.trim();
      if (net.isIP(candidate.replace(/%.*$/, '')) !== 0) {
        return normalizeIp(candidate);
      }
    }
  }
  return normalizeIp(req.socket.remoteAddress);
}

function expandIpv6(ip: string): string[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill('0'), ...right]
      : left;
  if (groups.length !== 8) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

export function isPrivateOrLanIp(ipRaw: string): boolean {
  const ip = normalizeIp(ipRaw);
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    // RFC 6598 CGNAT / Tailscale
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (family === 6) {
    if (ip === '::1') return true;
    const expanded = expandIpv6(ip);
    if (!expanded) return false;
    const first = Number.parseInt(expanded[0], 16);
    // ULA fc00::/7
    if ((first & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((first & 0xffc0) === 0xfe80) return true;
    return false;
  }
  return false;
}

export function discoveryRoomForIp(ipRaw: string, salt: string): string {
  const ip = normalizeIp(ipRaw);
  if (isPrivateOrLanIp(ip)) {
    return 'ip:lan';
  }
  let bucket = ip;
  if (net.isIPv6(ip)) {
    const expanded = expandIpv6(ip);
    if (expanded) {
      bucket = expanded.slice(0, 4).join(':') + '::/64';
    }
  }
  const digest = crypto
    .createHash('sha256')
    .update(`${salt}:${bucket}`)
    .digest('hex')
    .slice(0, 16);
  return `ip:${digest}`;
}

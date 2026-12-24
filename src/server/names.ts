import crypto from 'node:crypto';

export type DeviceType = 'mobile' | 'tablet' | 'desktop';

export interface DeviceInfo {
  deviceType: DeviceType;
  os: string;
  browser: string;
}

const ADJECTIVES = [
  '星海',
  '青云',
  '流光',
  '松风',
  '澄澈',
  '微澜',
  '初霁',
  '晨曦',
  '远岚',
  '霜林',
  '南风',
  '轻舟',
  '云舒',
  '霁月',
  '晴川',
  '望舒',
];

export function detectDevice(userAgent: string | undefined): DeviceInfo {
  const ua = userAgent || '';

  let os = 'Device';
  let deviceType: DeviceType = 'desktop';

  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua))) {
    os = 'iPad';
    deviceType = 'tablet';
  } else if (/iPhone/i.test(ua)) {
    os = 'iPhone';
    deviceType = 'mobile';
  } else if (/Android/i.test(ua)) {
    os = 'Android';
    deviceType = /Mobile/i.test(ua) ? 'mobile' : 'tablet';
  } else if (/CrOS/i.test(ua)) {
    os = 'ChromeOS';
  } else if (/Windows/i.test(ua)) {
    os = 'Windows';
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    os = 'Mac';
  } else if (/Linux/i.test(ua)) {
    os = 'Linux';
  }

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) {
    browser = 'Edge';
  } else if (/OPR\/|Opera/i.test(ua)) {
    browser = 'Opera';
  } else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) {
    browser = 'Chrome';
  } else if (/Firefox\//i.test(ua)) {
    browser = 'Firefox';
  } else if (/Safari\//i.test(ua)) {
    browser = 'Safari';
  }

  return { deviceType, os, browser };
}

export function generateDisplayName(seed: string, device: DeviceInfo): string {
  const digest = crypto.createHash('sha256').update(seed).digest();
  const adj = ADJECTIVES[digest[0]! % ADJECTIVES.length]!;
  return `${adj} ${device.os}`;
}

export function sanitizeDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : null;
}

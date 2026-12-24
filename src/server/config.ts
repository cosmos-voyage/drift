import crypto from 'node:crypto';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface DriftConfig {
  host: string;
  port: number;
  trustProxy: boolean;
  accessPassword: string;
  sessionSecret: string;
  iceServers: IceServerConfig[];
  maxWsPayloadBytes: number;
  maxPeersPerIp: number;
  heartbeatMs: number;
  pairCodeTtlMs: number;
  version: string;
}

const DEFAULT_ICE_SERVERS: IceServerConfig[] = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
];

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function parseBool(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseIceServers(raw: string | undefined): IceServerConfig[] {
  if (!raw || raw.trim() === '') return DEFAULT_ICE_SERVERS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return DEFAULT_ICE_SERVERS;
    }
    const valid = parsed.filter(
      (item): item is IceServerConfig =>
        typeof item === 'object' &&
        item !== null &&
        'urls' in item &&
        (typeof (item as IceServerConfig).urls === 'string' ||
          Array.isArray((item as IceServerConfig).urls)),
    );
    return valid.length > 0 ? valid : DEFAULT_ICE_SERVERS;
  } catch {
    return DEFAULT_ICE_SERVERS;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DriftConfig {
  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: parsePort(env.PORT, 3030),
    trustProxy: parseBool(env.TRUST_PROXY),
    accessPassword: (env.ACCESS_PASSWORD || '').trim(),
    sessionSecret:
      (env.SESSION_SECRET || '').trim() ||
      crypto.randomBytes(32).toString('hex'),
    iceServers: parseIceServers(env.ICE_SERVERS_JSON),
    maxWsPayloadBytes: 64 * 1024,
    maxPeersPerIp: parsePort(env.MAX_PEERS_PER_IP, 20) || 20,
    heartbeatMs: 30_000,
    pairCodeTtlMs: 5 * 60 * 1000,
    version: '0.1.0',
  };
}

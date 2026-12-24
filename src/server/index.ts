import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { AuthManager, isSecureRequest, SESSION_COOKIE_NAME } from './auth.js';
import { loadConfig, type DriftConfig } from './config.js';
import { extractClientIp } from './ip.js';
import { SignalingHub } from './signaling.js';

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const MAX_AUTH_BODY_BYTES = 4096;

function resolvePublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../public'),
    path.resolve(here, '../../public'),
    path.resolve(process.cwd(), 'public'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0]!;
}

function setSecurityHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(
  req: IncomingMessage,
  limitBytes: number,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        aborted = true;
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => {
      if (!aborted) resolve(null);
    });
  });
}

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export interface DriftServerInstance {
  server: http.Server;
  wss: WebSocketServer;
  hub: SignalingHub;
  config: DriftConfig;
  start: () => Promise<{ host: string; port: number }>;
  stop: () => Promise<void>;
}

export function createDriftServer(
  overrides: Partial<DriftConfig> = {},
): DriftServerInstance {
  const config: DriftConfig = { ...loadConfig(), ...overrides };
  const auth = new AuthManager(config.accessPassword, config.sessionSecret);
  const hub = new SignalingHub(config);
  const publicDir = resolvePublicDir();
  const publicRoot = path.resolve(publicDir);

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxWsPayloadBytes,
  });

  wss.on('connection', (ws, req) => {
    hub.handleConnection(ws, req);
  });

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(rawUrl, 'http://localhost').pathname);
    } catch {
      sendJson(res, 400, { error: 'bad-request' });
      return;
    }

    if (pathname === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        peers: hub.peerCount(),
        version: config.version,
      });
      return;
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      sendJson(res, 200, {
        authRequired: auth.isEnabled(),
        authenticated: auth.isRequestAuthenticated(req),
        iceServers: config.iceServers,
      });
      return;
    }

    if (pathname === '/api/auth' && req.method === 'POST') {
      if (!auth.isEnabled()) {
        sendJson(res, 200, { ok: true });
        return;
      }
      const ip = extractClientIp(req, config.trustProxy);
      const limit = auth.checkRateLimit(ip);
      if (!limit.allowed) {
        sendJson(
          res,
          429,
          { error: 'too-many-attempts', retryAfterSec: limit.retryAfterSec },
          { 'Retry-After': String(limit.retryAfterSec) },
        );
        return;
      }
      const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!auth.verifyPassword(password)) {
        auth.recordFailure(ip);
        sendJson(res, 401, { error: 'invalid-password' });
        return;
      }
      auth.clearFailures(ip);
      const token = auth.issueToken();
      const secureFlag = isSecureRequest(req, config.trustProxy) ? '; Secure' : '';
      sendJson(
        res,
        200,
        { ok: true },
        {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 60 * 60}${secureFlag}`,
        },
      );
      return;
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      const secureFlag = isSecureRequest(req, config.trustProxy) ? '; Secure' : '';
      sendJson(
        res,
        200,
        { ok: true },
        {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`,
        },
      );
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'method-not-allowed' });
      return;
    }

    // Reject obvious traversal segments before resolving
    if (pathname.includes('\0') || rawUrl.includes('..')) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(publicRoot, relPath);
    if (
      !candidate.startsWith(publicRoot + path.sep) &&
      candidate !== path.join(publicRoot, 'index.html')
    ) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }

    fs.stat(candidate, (err, stat) => {
      if (err || !stat.isFile()) {
        sendJson(res, 404, { error: 'not-found' });
        return;
      }
      const ext = path.extname(candidate).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const cacheControl =
        ext === '.html' ? 'no-cache' : 'public, max-age=3600';
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Cache-Control': cacheControl,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(candidate);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'read-failed' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }
    if (pathname !== '/ws') {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }
    if (!auth.isRequestAuthenticated(req)) {
      rejectUpgrade(socket, '401 Unauthorized');
      return;
    }
    const ip = extractClientIp(req, config.trustProxy);
    if (!hub.canAcceptIp(ip)) {
      rejectUpgrade(socket, '429 Too Many Requests');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const start = async () => {
    hub.startHeartbeat();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      return { host: addr.address, port: addr.port };
    }
    return { host: config.host, port: config.port };
  };

  const stop = async () => {
    hub.close();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  };

  return { server, wss, hub, config, start, stop };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const instance = createDriftServer();
  instance
    .start()
    .then(({ host, port }) => {
      console.log(`drift v${instance.config.version} listening on http://${host}:${port}`);
      if (instance.config.accessPassword) {
        console.log('Access passphrase gate: ENABLED');
      }
      if (instance.config.trustProxy) {
        console.log('Trust reverse proxy headers: ENABLED');
      }
    })
    .catch((err) => {
      console.error('Failed to start drift:', err);
      process.exit(1);
    });

  const shutdown = () => {
    void instance.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

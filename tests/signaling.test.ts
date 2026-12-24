import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket } from 'ws';

import { createDriftServer } from '../src/server/index.js';

interface TestClient {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  waitFor: (predicate: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  send: (obj: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function connectClient(
  port: number,
  headers: Record<string, string> = {},
): Promise<TestClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }> = [];

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.pred(msg)) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve(msg);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  return {
    ws,
    messages,
    waitFor(pred, timeoutMs = 4000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for message. Got: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    close() {
      return new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

test('LAN auto-discovery and same-NAT grouping with trustProxy', async () => {
  const srv = createDriftServer({ port: 0, trustProxy: true });
  const { port } = await srv.start();
  try {
    const a = await connectClient(port, { 'x-forwarded-for': '192.168.31.10' });
    const b = await connectClient(port, { 'x-forwarded-for': '10.0.0.25' });
    const welcomeA = await a.waitFor((m) => m.type === 'welcome');
    const welcomeB = await b.waitFor((m) => m.type === 'welcome');
    assert.equal(welcomeA.inLan, true);
    assert.equal(welcomeB.inLan, true);

    const bId = (welcomeB.self as { id: string }).id;
    const joined = await a.waitFor(
      (m) => m.type === 'peer-joined' && (m.peer as { id: string }).id === bId,
    );
    assert.equal((joined.peer as { relation: string }).relation, 'lan');

    await b.close();
    const left = await a.waitFor((m) => m.type === 'peer-left' && m.peerId === bId);
    assert.equal(left.peerId, bId);
    await a.close();
  } finally {
    await srv.stop();
  }
});

test('cross-network isolation and 6-digit pairing + rejoin', async () => {
  const srv = createDriftServer({ port: 0, trustProxy: true });
  const { port } = await srv.start();
  try {
    const a = await connectClient(port, { 'x-forwarded-for': '203.0.113.10' });
    const b = await connectClient(port, { 'x-forwarded-for': '198.51.100.20' });
    const welcomeA = await a.waitFor((m) => m.type === 'welcome');
    const welcomeB = await b.waitFor((m) => m.type === 'welcome');
    const aId = (welcomeA.self as { id: string }).id;
    const bId = (welcomeB.self as { id: string }).id;
    assert.equal(welcomeA.inLan, false);
    assert.equal(welcomeB.inLan, false);

    // Peers must NOT see each other initially
    const peersA = await a.waitFor((m) => m.type === 'peers');
    const peersB = await b.waitFor((m) => m.type === 'peers');
    assert.deepEqual(peersA.peers, []);
    assert.deepEqual(peersB.peers, []);

    // Unauthorized signal across networks must NOT relay
    a.send({ type: 'signal', to: bId, signal: { description: { type: 'offer', sdp: 'fake' } } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.messages.some((m) => m.type === 'signal'), false);

    // 6-digit pairing
    a.send({ type: 'pair-create' });
    const created = await a.waitFor((m) => m.type === 'pair-created');
    const code = created.code as string;
    assert.match(code, /^\d{6}$/);

    b.send({ type: 'pair-join', code });
    const linkedA = await a.waitFor((m) => m.type === 'pair-linked');
    const linkedB = await b.waitFor((m) => m.type === 'pair-linked');
    assert.equal(linkedA.roomToken, linkedB.roomToken);
    const token = linkedA.roomToken as string;

    // Signal MUST relay once paired
    a.send({ type: 'signal', to: bId, signal: { description: { type: 'offer', sdp: 'paired-ok' } } });
    const relayed = await b.waitFor((m) => m.type === 'signal');
    assert.equal(relayed.from, aId);

    // Reconnect and restore pair presence with pair-rejoin
    await b.close();
    const b2 = await connectClient(port, { 'x-forwarded-for': '198.51.100.99' });
    const welcomeB2 = await b2.waitFor((m) => m.type === 'welcome');
    const b2Id = (welcomeB2.self as { id: string }).id;
    b2.send({ type: 'pair-rejoin', tokens: [token] });
    const rejoined = await a.waitFor(
      (m) => m.type === 'peer-joined' && (m.peer as { id: string }).id === b2Id,
    );
    assert.equal((rejoined.peer as { relation: string }).relation, 'paired');

    await a.close();
    await b2.close();
  } finally {
    await srv.stop();
  }
});

test('ad-hoc room join and leave', async () => {
  const srv = createDriftServer({ port: 0, trustProxy: true });
  const { port } = await srv.start();
  try {
    const a = await connectClient(port, { 'x-forwarded-for': '203.0.113.1' });
    const b = await connectClient(port, { 'x-forwarded-for': '198.51.100.2' });
    const welcomeB = await b.waitFor((m) => m.type === 'welcome');
    const bId = (welcomeB.self as { id: string }).id;

    a.send({ type: 'room-join', code: 'demo9' });
    await a.waitFor((m) => m.type === 'room-joined' && m.code === 'DEMO9');
    b.send({ type: 'room-join', code: 'DEMO9' });
    await b.waitFor((m) => m.type === 'room-joined' && m.code === 'DEMO9');

    const joined = await a.waitFor(
      (m) => m.type === 'peer-joined' && (m.peer as { id: string }).id === bId,
    );
    assert.equal((joined.peer as { relation: string }).relation, 'room');

    b.send({ type: 'room-leave' });
    await a.waitFor((m) => m.type === 'peer-left' && m.peerId === bId);

    await a.close();
    await b.close();
  } finally {
    await srv.stop();
  }
});

test('passphrase gate protects /ws, enforces cookie auth and rate limits', async () => {
  const srv = createDriftServer({
    port: 0,
    accessPassword: 'secret-passphrase-123',
    trustProxy: true,
  });
  const { port } = await srv.start();
  try {
    // Unauthenticated WS rejected with 401
    await assert.rejects(
      () => connectClient(port),
      /401/,
    );

    // Wrong password returns 401
    const badRes = await fetch(`http://127.0.0.1:${port}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badRes.status, 401);

    // Valid password returns HttpOnly cookie and allows WS upgrade
    const goodRes = await fetch(`http://127.0.0.1:${port}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.56' },
      body: JSON.stringify({ password: 'secret-passphrase-123' }),
    });
    assert.equal(goodRes.status, 200);
    const setCookie = goodRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /drift_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookiePair = setCookie.split(';')[0]!;

    const client = await connectClient(port, { Cookie: cookiePair });
    const welcome = await client.waitFor((m) => m.type === 'welcome');
    assert.equal(welcome.type, 'welcome');
    await client.close();

    // Brute force triggers 429
    let lastStatus = 0;
    for (let i = 0; i < 11; i += 1) {
      const r = await fetch(`http://127.0.0.1:${port}/api/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.77' },
        body: JSON.stringify({ password: 'nope' }),
      });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    await srv.stop();
  }
});

test('security headers, /healthz, and static path traversal protection', async () => {
  const srv = createDriftServer({ port: 0 });
  const { port } = await srv.start();
  try {
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
    assert.ok((home.headers.get('content-security-policy') || '').includes("default-src 'self'"));

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as { ok: boolean; version: string };
    assert.equal(body.ok, true);
    assert.equal(body.version, '0.1.0');

    const traversal = await fetch(`http://127.0.0.1:${port}/..%2fpackage.json`);
    assert.ok(traversal.status === 403 || traversal.status === 404);
  } finally {
    await srv.stop();
  }
});

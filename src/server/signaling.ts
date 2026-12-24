import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';

import type { DriftConfig } from './config.js';
import { discoveryRoomForIp, extractClientIp } from './ip.js';
import {
  detectDevice,
  generateDisplayName,
  sanitizeDisplayName,
  type DeviceType,
} from './names.js';

export type PeerRelation = 'paired' | 'room' | 'lan';

export interface PeerPublicInfo {
  id: string;
  displayName: string;
  deviceType: DeviceType;
  os: string;
  browser: string;
  relation: PeerRelation;
}

interface PeerRecord {
  id: string;
  ws: WebSocket;
  ip: string;
  displayName: string;
  deviceType: DeviceType;
  os: string;
  browser: string;
  discoveryRoom: string;
  rooms: Set<string>;
  isAlive: boolean;
  pairCodesCreated: number[];
}

interface PairCodeEntry {
  ownerId: string;
  expiresAt: number;
}

const TOKEN_RE = /^[a-f0-9]{64}$/i;
const ROOM_CODE_RE = /^[A-Z0-9]{4,12}$/;
const PAIR_CODE_RE = /^\d{6}$/;
const MAX_PAIR_TOKENS = 32;
const MAX_PAIR_CODES_PER_MIN = 10;

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export class SignalingHub {
  private readonly config: DriftConfig;
  private readonly peers = new Map<string, PeerRecord>();
  private readonly rooms = new Map<string, Set<string>>();
  private readonly ipCounts = new Map<string, number>();
  private readonly pairCodes = new Map<string, PairCodeEntry>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(config: DriftConfig) {
    this.config = config;
  }

  peerCount(): number {
    return this.peers.size;
  }

  canAcceptIp(ip: string): boolean {
    return (this.ipCounts.get(ip) ?? 0) < this.config.maxPeersPerIp;
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, entry] of this.pairCodes.entries()) {
        if (entry.expiresAt <= now || !this.peers.has(entry.ownerId)) {
          this.pairCodes.delete(code);
        }
      }
      for (const peer of this.peers.values()) {
        if (!peer.isAlive) {
          peer.ws.terminate();
          continue;
        }
        peer.isAlive = false;
        try {
          peer.ws.ping();
        } catch {
          peer.ws.terminate();
        }
      }
    }, this.config.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const peer of this.peers.values()) {
      try {
        peer.ws.close(1001, 'server shutdown');
      } catch {
        peer.ws.terminate();
      }
    }
    this.peers.clear();
    this.rooms.clear();
    this.ipCounts.clear();
    this.pairCodes.clear();
  }

  handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const ip = extractClientIp(req, this.config.trustProxy);
    const id = crypto.randomUUID();
    const device = detectDevice(req.headers['user-agent']);
    const discoveryRoom = discoveryRoomForIp(ip, this.config.sessionSecret);
    const peer: PeerRecord = {
      id,
      ws,
      ip,
      displayName: generateDisplayName(id, device),
      deviceType: device.deviceType,
      os: device.os,
      browser: device.browser,
      discoveryRoom,
      rooms: new Set(),
      isAlive: true,
      pairCodesCreated: [],
    };

    this.peers.set(id, peer);
    this.ipCounts.set(ip, (this.ipCounts.get(ip) ?? 0) + 1);
    this.joinRoom(peer, discoveryRoom);

    this.send(peer, {
      type: 'welcome',
      self: {
        id: peer.id,
        displayName: peer.displayName,
        deviceType: peer.deviceType,
        os: peer.os,
        browser: peer.browser,
      },
      inLan: discoveryRoom === 'ip:lan',
    });

    this.sendPeerList(peer);
    this.broadcastPresence(peer, 'peer-joined');

    ws.on('pong', () => {
      peer.isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      this.handleMessage(peer, data.toString('utf8'));
    });

    ws.on('close', () => {
      this.handleDisconnect(peer);
    });

    ws.on('error', () => {
      this.handleDisconnect(peer);
    });
  }

  private handleMessage(peer: PeerRecord, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof msg.type === 'string' ? msg.type : '';
    switch (type) {
      case 'ping':
        this.send(peer, { type: 'pong' });
        break;
      case 'display-name':
        this.handleDisplayName(peer, msg.displayName);
        break;
      case 'pair-create':
        this.handlePairCreate(peer);
        break;
      case 'pair-join':
        this.handlePairJoin(peer, msg.code);
        break;
      case 'pair-rejoin':
        this.handlePairRejoin(peer, msg.tokens);
        break;
      case 'pair-remove':
        this.handlePairRemove(peer, msg.token);
        break;
      case 'room-join':
        this.handleRoomJoin(peer, msg.code);
        break;
      case 'room-leave':
        this.handleRoomLeave(peer);
        break;
      case 'signal':
        this.handleSignal(peer, msg.to, msg.signal);
        break;
      default:
        break;
    }
  }

  private handleDisplayName(peer: PeerRecord, rawName: unknown): void {
    const clean = sanitizeDisplayName(rawName);
    if (!clean) return;
    peer.displayName = clean;
    this.broadcastPresence(peer, 'peer-updated');
  }

  private handlePairCreate(peer: PeerRecord): void {
    const now = Date.now();
    peer.pairCodesCreated = peer.pairCodesCreated.filter(
      (ts) => now - ts < 60_000,
    );
    if (peer.pairCodesCreated.length >= MAX_PAIR_CODES_PER_MIN) {
      this.send(peer, {
        type: 'pair-error',
        reason: 'rate-limit',
      });
      return;
    }
    // Remove any existing active code owned by this peer
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.ownerId === peer.id) {
        this.pairCodes.delete(code);
      }
    }
    let code = '';
    for (let i = 0; i < 16; i += 1) {
      const candidate = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      if (!this.pairCodes.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      this.send(peer, { type: 'pair-error', reason: 'unavailable' });
      return;
    }
    this.pairCodes.set(code, {
      ownerId: peer.id,
      expiresAt: now + this.config.pairCodeTtlMs,
    });
    peer.pairCodesCreated.push(now);
    this.send(peer, {
      type: 'pair-created',
      code,
      expiresInMs: this.config.pairCodeTtlMs,
    });
  }

  private handlePairJoin(peer: PeerRecord, rawCode: unknown): void {
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!PAIR_CODE_RE.test(code)) {
      this.send(peer, { type: 'pair-error', reason: 'invalid-code' });
      return;
    }
    const entry = this.pairCodes.get(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.pairCodes.delete(code);
      this.send(peer, { type: 'pair-error', reason: 'expired-code' });
      return;
    }
    if (entry.ownerId === peer.id) {
      this.send(peer, { type: 'pair-error', reason: 'self-pair' });
      return;
    }
    const owner = this.peers.get(entry.ownerId);
    if (!owner) {
      this.pairCodes.delete(code);
      this.send(peer, { type: 'pair-error', reason: 'expired-code' });
      return;
    }

    this.pairCodes.delete(code);
    const pairKey = crypto.randomBytes(32).toString('base64url');
    const roomToken = sha256Hex(pairKey);
    const roomId = `pair:${roomToken}`;

    this.joinRoom(owner, roomId);
    this.joinRoom(peer, roomId);

    this.send(owner, {
      type: 'pair-linked',
      pairKey,
      roomToken,
      peer: this.toPublicInfo(owner, peer),
    });
    this.send(peer, {
      type: 'pair-linked',
      pairKey,
      roomToken,
      peer: this.toPublicInfo(peer, owner),
    });
    this.send(owner, {
      type: 'peer-joined',
      peer: this.toPublicInfo(owner, peer),
    });
    this.send(peer, {
      type: 'peer-joined',
      peer: this.toPublicInfo(peer, owner),
    });
  }

  private handlePairRejoin(peer: PeerRecord, rawTokens: unknown): void {
    if (!Array.isArray(rawTokens)) return;
    const validTokens = rawTokens
      .filter((t): t is string => typeof t === 'string' && TOKEN_RE.test(t))
      .slice(0, MAX_PAIR_TOKENS)
      .map((t) => t.toLowerCase());

    for (const token of validTokens) {
      const roomId = `pair:${token}`;
      const members = this.rooms.get(roomId);
      const alreadyInRoom = peer.rooms.has(roomId);
      this.joinRoom(peer, roomId);
      if (!alreadyInRoom && members) {
        for (const otherId of members) {
          if (otherId === peer.id) continue;
          const other = this.peers.get(otherId);
          if (!other) continue;
          this.send(other, {
            type: 'peer-joined',
            peer: this.toPublicInfo(other, peer),
          });
          this.send(peer, {
            type: 'peer-joined',
            peer: this.toPublicInfo(peer, other),
          });
        }
      }
    }
  }

  private handlePairRemove(peer: PeerRecord, rawToken: unknown): void {
    if (typeof rawToken !== 'string' || !TOKEN_RE.test(rawToken)) return;
    const roomId = `pair:${rawToken.toLowerCase()}`;
    if (!peer.rooms.has(roomId)) return;
    const oldMembers = [...(this.rooms.get(roomId) ?? [])];
    this.leaveRoom(peer, roomId);
    for (const otherId of oldMembers) {
      if (otherId === peer.id) continue;
      const other = this.peers.get(otherId);
      if (!other) continue;
      if (this.sharedRelation(peer, other) === null) {
        this.send(other, { type: 'peer-left', peerId: peer.id });
        this.send(peer, { type: 'peer-left', peerId: other.id });
      } else {
        this.send(other, {
          type: 'peer-updated',
          peer: this.toPublicInfo(other, peer),
        });
        this.send(peer, {
          type: 'peer-updated',
          peer: this.toPublicInfo(peer, other),
        });
      }
    }
  }

  private handleRoomJoin(peer: PeerRecord, rawCode: unknown): void {
    const code =
      typeof rawCode === 'string'
        ? rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
        : '';
    if (!ROOM_CODE_RE.test(code)) {
      this.send(peer, { type: 'room-error', reason: 'invalid-code' });
      return;
    }
    this.leaveAdHocRooms(peer);
    const roomId = `room:${code}`;
    const members = this.rooms.get(roomId);
    this.joinRoom(peer, roomId);
    this.send(peer, { type: 'room-joined', code });
    if (members) {
      for (const otherId of members) {
        if (otherId === peer.id) continue;
        const other = this.peers.get(otherId);
        if (!other) continue;
        this.send(other, {
          type: 'peer-joined',
          peer: this.toPublicInfo(other, peer),
        });
        this.send(peer, {
          type: 'peer-joined',
          peer: this.toPublicInfo(peer, other),
        });
      }
    }
  }

  private handleRoomLeave(peer: PeerRecord): void {
    this.leaveAdHocRooms(peer);
    this.send(peer, { type: 'room-left' });
  }

  private leaveAdHocRooms(peer: PeerRecord): void {
    const adHoc = [...peer.rooms].filter((r) => r.startsWith('room:'));
    for (const roomId of adHoc) {
      const oldMembers = [...(this.rooms.get(roomId) ?? [])];
      this.leaveRoom(peer, roomId);
      for (const otherId of oldMembers) {
        if (otherId === peer.id) continue;
        const other = this.peers.get(otherId);
        if (!other) continue;
        if (this.sharedRelation(peer, other) === null) {
          this.send(other, { type: 'peer-left', peerId: peer.id });
          this.send(peer, { type: 'peer-left', peerId: other.id });
        } else {
          this.send(other, {
            type: 'peer-updated',
            peer: this.toPublicInfo(other, peer),
          });
          this.send(peer, {
            type: 'peer-updated',
            peer: this.toPublicInfo(peer, other),
          });
        }
      }
    }
  }

  private handleSignal(peer: PeerRecord, toRaw: unknown, signal: unknown): void {
    if (typeof toRaw !== 'string' || typeof signal !== 'object' || signal === null) {
      return;
    }
    const target = this.peers.get(toRaw);
    if (!target || target.id === peer.id) return;
    if (this.sharedRelation(peer, target) === null) {
      // Never relay SDP/ICE between peers that do not share any room
      return;
    }
    this.send(target, {
      type: 'signal',
      from: peer.id,
      signal,
    });
  }

  private handleDisconnect(peer: PeerRecord): void {
    if (!this.peers.has(peer.id)) return;
    const visiblePeers = this.collectVisiblePeers(peer);
    this.peers.delete(peer.id);

    const remaining = (this.ipCounts.get(peer.ip) ?? 1) - 1;
    if (remaining <= 0) {
      this.ipCounts.delete(peer.ip);
    } else {
      this.ipCounts.set(peer.ip, remaining);
    }

    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.ownerId === peer.id) {
        this.pairCodes.delete(code);
      }
    }
    for (const roomId of [...peer.rooms]) {
      this.leaveRoom(peer, roomId);
    }
    for (const other of visiblePeers) {
      this.send(other, { type: 'peer-left', peerId: peer.id });
    }
  }

  private joinRoom(peer: PeerRecord, roomId: string): void {
    peer.rooms.add(roomId);
    let set = this.rooms.get(roomId);
    if (!set) {
      set = new Set();
      this.rooms.set(roomId, set);
    }
    set.add(peer.id);
  }

  private leaveRoom(peer: PeerRecord, roomId: string): void {
    peer.rooms.delete(roomId);
    const set = this.rooms.get(roomId);
    if (set) {
      set.delete(peer.id);
      if (set.size === 0) {
        this.rooms.delete(roomId);
      }
    }
  }

  private sharedRelation(a: PeerRecord, b: PeerRecord): PeerRelation | null {
    let foundRoom = false;
    let foundLan = false;
    for (const roomId of a.rooms) {
      if (!b.rooms.has(roomId)) continue;
      if (roomId.startsWith('pair:')) return 'paired';
      if (roomId.startsWith('room:')) foundRoom = true;
      if (roomId.startsWith('ip:')) foundLan = true;
    }
    if (foundRoom) return 'room';
    if (foundLan) return 'lan';
    return null;
  }

  private collectVisiblePeers(peer: PeerRecord): PeerRecord[] {
    const seen = new Set<string>();
    const out: PeerRecord[] = [];
    for (const roomId of peer.rooms) {
      const members = this.rooms.get(roomId);
      if (!members) continue;
      for (const otherId of members) {
        if (otherId === peer.id || seen.has(otherId)) continue;
        const other = this.peers.get(otherId);
        if (!other) continue;
        seen.add(otherId);
        out.push(other);
      }
    }
    return out;
  }

  private toPublicInfo(viewer: PeerRecord, target: PeerRecord): PeerPublicInfo {
    return {
      id: target.id,
      displayName: target.displayName,
      deviceType: target.deviceType,
      os: target.os,
      browser: target.browser,
      relation: this.sharedRelation(viewer, target) ?? 'lan',
    };
  }

  private sendPeerList(peer: PeerRecord): void {
    const list = this.collectVisiblePeers(peer).map((other) =>
      this.toPublicInfo(peer, other),
    );
    this.send(peer, { type: 'peers', peers: list });
  }

  private broadcastPresence(
    peer: PeerRecord,
    type: 'peer-joined' | 'peer-updated',
  ): void {
    for (const other of this.collectVisiblePeers(peer)) {
      this.send(other, {
        type,
        peer: this.toPublicInfo(other, peer),
      });
    }
  }

  private send(peer: PeerRecord, payload: Record<string, unknown>): void {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    try {
      peer.ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing sockets
    }
  }
}

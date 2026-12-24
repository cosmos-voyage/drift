import { createZipBlob } from './zip.js';

const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1 * 1024 * 1024;

function sanitizeFileName(name) {
  const cleaned = String(name || 'file')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim();
  return cleaned || 'file';
}

function sanitizeRelPath(relPath, fallbackName) {
  const parts = String(relPath || fallbackName || 'file')
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .filter((p) => p && p !== '.' && p !== '..');
  return parts.length > 0 ? parts.join('/') : sanitizeFileName(fallbackName);
}

async function sha256Hex(buffer) {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const hash = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFileName(filename);
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export class PeerTransferSession {
  constructor({ peerId, isPolite, iceServers, sendSignal, callbacks }) {
    this.peerId = peerId;
    this.isPolite = isPolite;
    this.iceServers = iceServers;
    this.sendSignal = sendSignal;
    this.callbacks = callbacks;

    this.pc = null;
    this.dc = null;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.pendingOpenResolvers = [];

    this.outgoing = null;
    this.incoming = null;
    this.pendingActions = [];
  }

  ensureConnection() {
    if (this.pc) return this.pc;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(this.peerId, { candidate: event.candidate.toJSON() });
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        this.sendSignal(this.peerId, { description: pc.localDescription.toJSON() });
      } catch {
        // Ignore transient negotiation race
      } finally {
        this.makingOffer = false;
      }
    };

    pc.ondatachannel = (event) => {
      this.attachChannel(event.channel);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.handleDisconnect('connection-failed');
      }
    };

    return pc;
  }

  attachChannel(channel) {
    this.dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;

    channel.onopen = () => {
      const resolvers = this.pendingOpenResolvers.splice(0);
      for (const r of resolvers) r.resolve(channel);
      const queued = this.pendingActions.splice(0);
      for (const fn of queued) fn();
    };

    channel.onclose = () => {
      this.handleDisconnect('channel-closed');
    };

    channel.onerror = () => {
      this.handleDisconnect('channel-error');
    };

    channel.onmessage = (event) => {
      if (typeof event.data === 'string') {
        this.handleControlMessage(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryChunk(event.data);
      }
    };
  }

  async waitForChannel() {
    if (this.dc && this.dc.readyState === 'open') return this.dc;
    const pc = this.ensureConnection();
    if (!this.dc) {
      const channel = pc.createDataChannel('drift-data', { ordered: true });
      this.attachChannel(channel);
    }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        const idx = this.pendingOpenResolvers.findIndex((r) => r.resolve === wrappedResolve);
        if (idx >= 0) this.pendingOpenResolvers.splice(idx, 1);
        reject(new Error('timeout'));
      }, 20_000);
      const wrappedResolve = (ch) => {
        window.clearTimeout(timer);
        resolve(ch);
      };
      const wrappedReject = (err) => {
        window.clearTimeout(timer);
        reject(err);
      };
      this.pendingOpenResolvers.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  async handleSignal(signal) {
    const pc = this.ensureConnection();
    try {
      if (signal.description) {
        const desc = signal.description;
        const offerCollision =
          desc.type === 'offer' && (this.makingOffer || pc.signalingState !== 'stable');
        this.ignoreOffer = !this.isPolite && offerCollision;
        if (this.ignoreOffer) return;

        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          this.sendSignal(this.peerId, { description: pc.localDescription.toJSON() });
        }
      } else if (signal.candidate) {
        try {
          await pc.addIceCandidate(signal.candidate);
        } catch (err) {
          if (!this.ignoreOffer) throw err;
        }
      }
    } catch {
      this.handleDisconnect('signal-error');
    }
  }

  sendJson(obj) {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify(obj));
    }
  }

  async sendText(text) {
    await this.waitForChannel();
    this.sendJson({ type: 'text', text });
  }

  async sendFiles(items) {
    const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.outgoing = {
      id,
      items,
      totalBytes,
      sentBytes: 0,
      startedAt: Date.now(),
      cancelled: false,
    };

    this.callbacks.onOutgoingWaiting?.(this.peerId, id, items.length, totalBytes);
    try {
      await this.waitForChannel();
    } catch (err) {
      this.outgoing = null;
      this.callbacks.onError?.(this.peerId, err instanceof Error ? err.message : 'connect');
      return;
    }

    if (!this.outgoing || this.outgoing.id !== id || this.outgoing.cancelled) return;
    this.sendJson({
      type: 'file-offer',
      id,
      totalBytes,
      files: items.map((it) => ({
        name: sanitizeFileName(it.file.name),
        relPath: sanitizeRelPath(it.relPath, it.file.name),
        size: it.file.size,
        type: it.file.type || 'application/octet-stream',
      })),
    });
  }

  acceptIncoming(id) {
    if (!this.incoming || this.incoming.id !== id) return;
    this.incoming.accepted = true;
    this.incoming.startedAt = Date.now();
    this.sendJson({ type: 'file-accept', id });
    this.callbacks.onProgress?.({
      peerId: this.peerId,
      direction: 'recv',
      done: 0,
      total: this.incoming.totalBytes,
      startedAt: this.incoming.startedAt,
    });
  }

  rejectIncoming(id) {
    if (!this.incoming || this.incoming.id !== id) return;
    this.sendJson({ type: 'file-reject', id });
    this.incoming = null;
  }

  cancelActive() {
    if (this.outgoing) {
      const id = this.outgoing.id;
      this.outgoing.cancelled = true;
      this.outgoing = null;
      this.sendJson({ type: 'transfer-cancel', id });
    }
    if (this.incoming) {
      const id = this.incoming.id;
      this.incoming = null;
      this.sendJson({ type: 'transfer-cancel', id });
    }
  }

  handleControlMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'text':
        if (typeof msg.text === 'string') {
          this.callbacks.onText?.(this.peerId, msg.text);
        }
        break;
      case 'file-offer':
        this.incoming = {
          id: msg.id,
          files: Array.isArray(msg.files) ? msg.files : [],
          totalBytes: Number(msg.totalBytes) || 0,
          receivedBytes: 0,
          currentIndex: -1,
          currentChunks: [],
          completedEntries: [],
          accepted: false,
          startedAt: Date.now(),
        };
        this.callbacks.onIncomingOffer?.(this.peerId, this.incoming);
        break;
      case 'file-accept':
        if (this.outgoing && this.outgoing.id === msg.id) {
          this.outgoing.startedAt = Date.now();
          void this.pumpOutgoing(this.outgoing);
        }
        break;
      case 'file-reject':
        if (this.outgoing && this.outgoing.id === msg.id) {
          this.outgoing = null;
          this.callbacks.onRejected?.(this.peerId);
        }
        break;
      case 'file-start':
        if (this.incoming && this.incoming.accepted && this.incoming.id === msg.id) {
          this.incoming.currentIndex = Number(msg.index);
          this.incoming.currentChunks = [];
        }
        break;
      case 'file-end':
        if (this.incoming && this.incoming.accepted && this.incoming.id === msg.id) {
          void this.finalizeIncomingFile(this.incoming, msg.sha256 || null);
        }
        break;
      case 'transfer-done':
        if (this.incoming && this.incoming.accepted && this.incoming.id === msg.id) {
          this.finalizeIncomingTransfer(this.incoming);
          this.incoming = null;
        }
        break;
      case 'transfer-cancel':
        if (this.outgoing && this.outgoing.id === msg.id) {
          this.outgoing.cancelled = true;
          this.outgoing = null;
          this.callbacks.onCancelled?.(this.peerId);
        }
        if (this.incoming && this.incoming.id === msg.id) {
          this.incoming = null;
          this.callbacks.onCancelled?.(this.peerId);
        }
        break;
      default:
        break;
    }
  }

  async waitForDrain() {
    if (!this.dc || this.dc.bufferedAmount <= HIGH_WATER) return;
    await new Promise((resolve) => {
      const ch = this.dc;
      if (!ch) {
        resolve();
        return;
      }
      const onLow = () => {
        ch.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      ch.addEventListener('bufferedamountlow', onLow);
    });
  }

  async pumpOutgoing(state) {
    try {
      for (let i = 0; i < state.items.length; i += 1) {
        if (state.cancelled || !this.dc || this.dc.readyState !== 'open') return;
        const file = state.items[i].file;
        this.sendJson({ type: 'file-start', id: state.id, index: i });

        let offset = 0;
        const digestParts = [];
        const computeHash = file.size <= 128 * 1024 * 1024 && Boolean(globalThis.crypto?.subtle);

        while (offset < file.size) {
          if (state.cancelled || !this.dc || this.dc.readyState !== 'open') return;
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          const buf = await file.slice(offset, end).arrayBuffer();
          if (computeHash) digestParts.push(new Uint8Array(buf));
          await this.waitForDrain();
          if (state.cancelled || !this.dc || this.dc.readyState !== 'open') return;
          this.dc.send(buf);
          offset = end;
          state.sentBytes += buf.byteLength;
          this.callbacks.onProgress?.({
            peerId: this.peerId,
            direction: 'send',
            done: state.sentBytes,
            total: state.totalBytes,
            startedAt: state.startedAt,
          });
        }

        let sha256 = null;
        if (computeHash && digestParts.length > 0) {
          const merged = new Uint8Array(file.size);
          let pos = 0;
          for (const part of digestParts) {
            merged.set(part, pos);
            pos += part.byteLength;
          }
          sha256 = await sha256Hex(merged.buffer);
        }
        this.sendJson({ type: 'file-end', id: state.id, index: i, sha256 });
      }

      this.sendJson({ type: 'transfer-done', id: state.id });
      this.outgoing = null;
      this.callbacks.onDone?.(this.peerId, 'send');
    } catch (err) {
      if (this.outgoing === state) this.outgoing = null;
      this.callbacks.onError?.(this.peerId, err instanceof Error ? err.message : 'send-failed');
    }
  }

  handleBinaryChunk(buffer) {
    const state = this.incoming;
    if (!state || !state.accepted || state.currentIndex < 0) return;
    const chunk = new Uint8Array(buffer);
    state.currentChunks.push(chunk);
    state.receivedBytes += chunk.byteLength;
    this.callbacks.onProgress?.({
      peerId: this.peerId,
      direction: 'recv',
      done: state.receivedBytes,
      total: state.totalBytes,
      startedAt: state.startedAt,
    });
  }

  async finalizeIncomingFile(state, _expectedHash) {
    const meta = state.files[state.currentIndex];
    if (!meta) return;
    const total = state.currentChunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of state.currentChunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    state.currentChunks = [];
    state.completedEntries.push({
      name: sanitizeRelPath(meta.relPath, meta.name),
      fileName: sanitizeFileName(meta.name),
      type: meta.type || 'application/octet-stream',
      data: merged,
    });
  }

  finalizeIncomingTransfer(state) {
    const entries = state.completedEntries;
    if (entries.length === 1) {
      const single = entries[0];
      const blob = new Blob([single.data], { type: single.type });
      triggerDownload(blob, single.fileName);
    } else if (entries.length > 1) {
      const zipBlob = createZipBlob(
        entries.map((e) => ({ name: e.name, data: e.data })),
      );
      triggerDownload(zipBlob, 'drift-files.zip');
    }
    this.callbacks.onDone?.(this.peerId, 'recv');
  }

  handleDisconnect(reason) {
    const resolvers = this.pendingOpenResolvers.splice(0);
    for (const r of resolvers) r.reject(new Error(reason));
    if (this.outgoing) {
      this.outgoing = null;
      this.callbacks.onError?.(this.peerId, reason);
    }
    if (this.incoming && this.incoming.accepted) {
      this.incoming = null;
      this.callbacks.onError?.(this.peerId, reason);
    }
    this.close();
  }

  close() {
    if (this.dc) {
      this.dc.onmessage = null;
      this.dc.onopen = null;
      this.dc.onclose = null;
      this.dc.onerror = null;
      try {
        this.dc.close();
      } catch {
        // Ignore
      }
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.onnegotiationneeded = null;
      this.pc.ondatachannel = null;
      this.pc.onconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // Ignore
      }
      this.pc = null;
    }
  }
}

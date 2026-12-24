import { DICT } from './i18n.js';
import { PeerTransferSession } from './webrtc.js';

const STORE_NAME = 'drift/name/v1';
const STORE_LANG = 'drift/lang/v1';
const STORE_THEME = 'drift/theme/v1';
const STORE_PAIRED = 'drift/paired/v1';

const state = {
  lang: 'zh',
  theme: 'dark',
  iceServers: [],
  self: null,
  inLan: true,
  ws: null,
  reconnectDelay: 800,
  reconnectTimer: null,
  peers: new Map(), // peerId -> PeerPublicInfo
  sessions: new Map(), // peerId -> PeerTransferSession
  activeRoom: null,
  selectedPeerId: null,
  activeTransferPeerId: null,
  pairCode: null,
  pairExpireTimer: null,
  pairExpiresAt: 0,
  pairedDevices: loadPairedDevices(),
};

function lsGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function lsSet(key, val) {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // Ignore storage errors
  }
}

function loadPairedDevices() {
  try {
    const raw = lsGet(STORE_PAIRED);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function savePairedDevices() {
  lsSet(STORE_PAIRED, JSON.stringify(state.pairedDevices));
}

function t(key, vars = {}) {
  const table = DICT[state.lang] || DICT.zh;
  let str = table[key] || DICT.zh[key] || key;
  for (const [k, v] of Object.entries(vars)) {
    str = str.replace(`{${k}}`, String(v));
  }
  return str;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[i]}`;
}

function createDeviceSvg(deviceType, size = 26) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  if (deviceType === 'mobile') {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '7');
    rect.setAttribute('y', '2.5');
    rect.setAttribute('width', '10');
    rect.setAttribute('height', '19');
    rect.setAttribute('rx', '2.2');
    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', 'M11 18h2');
    svg.append(rect, line);
  } else if (deviceType === 'tablet') {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '4');
    rect.setAttribute('y', '3');
    rect.setAttribute('width', '16');
    rect.setAttribute('height', '18');
    rect.setAttribute('rx', '2.2');
    const dot = document.createElementNS(ns, 'path');
    dot.setAttribute('d', 'M12 17.5h.01');
    svg.append(rect, dot);
  } else {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '3');
    rect.setAttribute('y', '4');
    rect.setAttribute('width', '18');
    rect.setAttribute('height', '12.5');
    rect.setAttribute('rx', '2');
    const base = document.createElementNS(ns, 'path');
    base.setAttribute('d', 'M2 19.5h20');
    svg.append(rect, base);
  }
  return svg;
}

function showToast(msg, duration = 2600) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  stack.appendChild(el);
  window.setTimeout(() => el.remove(), duration);
}

function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = false;
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = true;
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', state.theme);
  const moon = document.getElementById('theme-icon-moon');
  const sun = document.getElementById('theme-icon-sun');
  if (moon && sun) {
    moon.hidden = state.theme === 'dark';
    sun.hidden = state.theme === 'light';
  }
}

function applyLang(lang) {
  state.lang = lang === 'en' ? 'en' : 'zh';
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  const langLabel = document.getElementById('lang-label');
  if (langLabel) langLabel.textContent = state.lang === 'zh' ? 'EN' : '中';

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  });
  updateConnectionBadge();
  renderPeers();
  renderSavedPairs();
}

function updateConnectionBadge() {
  const dot = document.getElementById('conn-dot');
  const label = document.getElementById('conn-label');
  const roomChip = document.getElementById('active-room-chip');
  const roomBtn = document.getElementById('btn-room');
  const roomBtnLabel = document.getElementById('room-btn-label');

  const isOpen = state.ws && state.ws.readyState === WebSocket.OPEN;
  if (dot) {
    dot.classList.toggle('online', Boolean(isOpen));
    dot.classList.toggle('offline', !isOpen && state.reconnectTimer !== null);
  }
  if (label) {
    if (isOpen) {
      label.textContent = state.inLan ? t('status.lan') : t('status.wan');
    } else if (state.reconnectTimer !== null) {
      label.textContent = t('status.offline');
    } else {
      label.textContent = t('status.connecting');
    }
  }
  if (roomChip && roomBtn && roomBtnLabel) {
    if (state.activeRoom) {
      roomChip.hidden = false;
      roomChip.textContent = `#${state.activeRoom}`;
      roomBtn.classList.add('is-active');
      roomBtnLabel.textContent = `#${state.activeRoom}`;
    } else {
      roomChip.hidden = true;
      roomBtn.classList.remove('is-active');
      roomBtnLabel.textContent = t('nav.room');
    }
  }
}

function renderPeers() {
  const grid = document.getElementById('peers-grid');
  const empty = document.getElementById('empty-state');
  if (!grid || !empty) return;

  grid.replaceChildren();
  const list = [...state.peers.values()];
  empty.hidden = list.length > 0;

  for (const peer of list) {
    const card = document.createElement('div');
    card.className = `peer-card rel-${peer.relation}`;
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', peer.displayName);

    const avatar = document.createElement('div');
    avatar.className = 'peer-avatar';
    avatar.appendChild(createDeviceSvg(peer.deviceType, 28));

    const badge = document.createElement('span');
    badge.className = 'peer-badge';
    badge.textContent = t(`peer.${peer.relation}`);

    const name = document.createElement('div');
    name.className = 'peer-name';
    name.textContent = peer.displayName;

    const sub = document.createElement('div');
    sub.className = 'peer-sub';
    sub.textContent = `${peer.os} · ${peer.browser}`;

    const actions = document.createElement('div');
    actions.className = 'peer-actions';

    const folderBtn = document.createElement('button');
    folderBtn.type = 'button';
    folderBtn.className = 'peer-mini-btn';
    folderBtn.textContent = t('peer.folder');
    folderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.selectedPeerId = peer.id;
      document.getElementById('folder-input')?.click();
    });

    const textBtn = document.createElement('button');
    textBtn.type = 'button';
    textBtn.className = 'peer-mini-btn';
    textBtn.textContent = t('peer.text');
    textBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openTextSendModal(peer);
    });

    actions.append(folderBtn, textBtn);
    card.append(avatar, name, sub, badge, actions);

    const openFilePicker = () => {
      state.selectedPeerId = peer.id;
      document.getElementById('file-input')?.click();
    };
    card.addEventListener('click', openFilePicker);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openFilePicker();
      }
    });

    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      card.classList.add('is-drop-target');
    });
    card.addEventListener('dragleave', () => {
      card.classList.remove('is-drop-target');
    });
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      card.classList.remove('is-drop-target');
      const items = await collectDroppedItems(e.dataTransfer);
      if (items.length > 0) {
        void sendFilesToPeer(peer.id, items);
      }
    });

    grid.appendChild(card);
  }
}

function renderSavedPairs() {
  const sec = document.getElementById('saved-pairs-section');
  const listEl = document.getElementById('saved-pairs-list');
  if (!sec || !listEl) return;

  listEl.replaceChildren();
  sec.hidden = state.pairedDevices.length === 0;

  for (const item of state.pairedDevices) {
    const li = document.createElement('li');
    li.className = 'saved-item';

    const label = document.createElement('span');
    label.textContent = item.name || 'Device';

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'ghost-btn btn-sm';
    rm.textContent = t('pair.remove');
    rm.addEventListener('click', () => {
      state.pairedDevices = state.pairedDevices.filter(
        (d) => d.roomToken !== item.roomToken,
      );
      savePairedDevices();
      wsSend({ type: 'pair-remove', token: item.roomToken });
      renderSavedPairs();
    });

    li.append(label, rm);
    listEl.appendChild(li);
  }
}

async function readEntryFiles(entry, prefix = '') {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => resolve([{ file, relPath: prefix ? `${prefix}/${file.name}` : file.name }]),
        () => resolve([]),
      );
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const allEntries = [];
    const readBatch = () =>
      new Promise((resolve) => {
        reader.readEntries(
          (batch) => resolve(batch || []),
          () => resolve([]),
        );
      });
    while (true) {
      const batch = await readBatch();
      if (!batch.length) break;
      allEntries.push(...batch);
    }
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const nested = [];
    for (const child of allEntries) {
      const files = await readEntryFiles(child, nextPrefix);
      nested.push(...files);
    }
    return nested;
  }
  return [];
}

async function collectDroppedItems(dataTransfer) {
  if (!dataTransfer) return [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const entries = [];
    for (const item of dataTransfer.items) {
      if (item.kind !== 'file') continue;
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          entries.push(entry);
          continue;
        }
      }
      const f = item.getAsFile();
      if (f) entries.push(f);
    }
    const out = [];
    for (const ent of entries) {
      if (ent instanceof File) {
        out.push({ file: ent, relPath: ent.name });
      } else {
        const nested = await readEntryFiles(ent);
        out.push(...nested);
      }
    }
    return out;
  }
  return [...(dataTransfer.files || [])].map((file) => ({
    file,
    relPath: file.name,
  }));
}

function getOrCreateSession(peerId) {
  let session = state.sessions.get(peerId);
  if (session) return session;

  const isPolite = Boolean(state.self && state.self.id < peerId);
  session = new PeerTransferSession({
    peerId,
    isPolite,
    iceServers: state.iceServers,
    sendSignal: (to, signal) => wsSend({ type: 'signal', to, signal }),
    callbacks: {
      onText: (fromId, text) => {
        const peer = state.peers.get(fromId);
        document.getElementById('text-recv-from').textContent = t('text.recvFrom', {
          name: peer?.displayName || 'Peer',
        });
        document.getElementById('text-recv-content').textContent = text;
        openModal('text-recv-modal');
      },
      onIncomingOffer: (fromId, incoming) => {
        state.activeTransferPeerId = fromId;
        const peer = state.peers.get(fromId);
        document.getElementById('offer-from').textContent = t('offer.from', {
          name: peer?.displayName || 'Peer',
          count: incoming.files.length,
        });
        const listEl = document.getElementById('offer-file-list');
        listEl.replaceChildren();
        for (const f of incoming.files) {
          const li = document.createElement('li');
          li.className = 'file-item';
          const n = document.createElement('span');
          n.className = 'file-item-name';
          n.textContent = f.relPath || f.name;
          const s = document.createElement('span');
          s.className = 'file-item-size';
          s.textContent = formatBytes(f.size);
          li.append(n, s);
          listEl.appendChild(li);
        }
        document.getElementById('offer-total').textContent = t('offer.total', {
          size: formatBytes(incoming.totalBytes),
        });
        const acceptBtn = document.getElementById('btn-offer-accept');
        const rejectBtn = document.getElementById('btn-offer-reject');
        acceptBtn.onclick = () => {
          closeModal('offer-modal');
          session.acceptIncoming(incoming.id);
          openModal('progress-modal');
        };
        rejectBtn.onclick = () => {
          closeModal('offer-modal');
          session.rejectIncoming(incoming.id);
        };
        openModal('offer-modal');
      },
      onOutgoingWaiting: (toId) => {
        state.activeTransferPeerId = toId;
        document.getElementById('progress-subtitle').textContent = t('progress.waiting');
        document.getElementById('progress-bar').style.width = '0%';
        document.getElementById('progress-pct').textContent = '0%';
        document.getElementById('progress-speed').textContent = '—';
        openModal('progress-modal');
      },
      onProgress: ({ peerId: pid, direction, done, total, startedAt }) => {
        const peer = state.peers.get(pid);
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100;
        const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const speed = done / elapsedSec;
        document.getElementById('progress-subtitle').textContent = t(
          direction === 'send' ? 'progress.sending' : 'progress.receiving',
          { name: peer?.displayName || 'Peer' },
        );
        document.getElementById('progress-bar').style.width = `${pct}%`;
        document.getElementById('progress-pct').textContent = `${pct}%`;
        document.getElementById('progress-speed').textContent = `${formatBytes(speed)}/s`;
      },
      onDone: (_pid, direction) => {
        closeModal('progress-modal');
        showToast(t(direction === 'send' ? 'progress.doneSend' : 'progress.doneRecv'));
      },
      onRejected: () => {
        closeModal('progress-modal');
        showToast(t('progress.rejected'));
      },
      onCancelled: () => {
        closeModal('progress-modal');
        closeModal('offer-modal');
        showToast(t('progress.cancelled'));
      },
      onError: (_pid, reason) => {
        closeModal('progress-modal');
        showToast(t('progress.failed', { reason }));
      },
    },
  });
  state.sessions.set(peerId, session);
  return session;
}

async function sendFilesToPeer(peerId, items) {
  if (!items.length) return;
  const session = getOrCreateSession(peerId);
  await session.sendFiles(items);
}

function openTextSendModal(peer) {
  state.selectedPeerId = peer.id;
  document.getElementById('text-send-target').textContent = t('text.sendTo', {
    name: peer.displayName,
  });
  document.getElementById('text-send-input').value = '';
  openModal('text-send-modal');
  document.getElementById('text-send-input').focus();
}

function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function connectWebSocket() {
  if (state.reconnectTimer) {
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    state.reconnectDelay = 800;
    updateConnectionBadge();

    const savedName = lsGet(STORE_NAME);
    if (savedName) {
      wsSend({ type: 'display-name', displayName: savedName });
    }
    if (state.pairedDevices.length > 0) {
      wsSend({
        type: 'pair-rejoin',
        tokens: state.pairedDevices.map((d) => d.roomToken),
      });
    }
    const urlRoom = new URLSearchParams(window.location.search).get('room');
    const desiredRoom = state.activeRoom || (urlRoom ? urlRoom.toUpperCase() : null);
    if (desiredRoom) {
      wsSend({ type: 'room-join', code: desiredRoom });
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  };

  ws.onclose = () => {
    state.peers.clear();
    for (const s of state.sessions.values()) s.close();
    state.sessions.clear();
    renderPeers();
    state.reconnectTimer = window.setTimeout(connectWebSocket, state.reconnectDelay);
    state.reconnectDelay = Math.min(10_000, Math.round(state.reconnectDelay * 1.5));
    updateConnectionBadge();
  };
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'welcome': {
      state.self = msg.self;
      state.inLan = Boolean(msg.inLan);
      const savedName = lsGet(STORE_NAME);
      const displayName = savedName || msg.self.displayName;
      document.getElementById('self-name').textContent = displayName;
      const avatar = document.getElementById('self-avatar');
      avatar.replaceChildren(createDeviceSvg(msg.self.deviceType, 22));
      updateConnectionBadge();
      break;
    }
    case 'peers':
      state.peers.clear();
      for (const p of msg.peers || []) {
        state.peers.set(p.id, p);
      }
      renderPeers();
      break;
    case 'peer-joined':
    case 'peer-updated':
      if (msg.peer && msg.peer.id) {
        state.peers.set(msg.peer.id, msg.peer);
        renderPeers();
      }
      break;
    case 'peer-left':
      if (msg.peerId) {
        state.peers.delete(msg.peerId);
        const session = state.sessions.get(msg.peerId);
        if (session) {
          session.close();
          state.sessions.delete(msg.peerId);
        }
        renderPeers();
      }
      break;
    case 'signal':
      if (msg.from && msg.signal) {
        const session = getOrCreateSession(msg.from);
        void session.handleSignal(msg.signal);
      }
      break;
    case 'pair-created': {
      state.pairCode = msg.code;
      state.pairExpiresAt = Date.now() + (msg.expiresInMs || 300_000);
      document.getElementById('pair-error').hidden = true;
      document.getElementById('pair-code-display').textContent =
        `${msg.code.slice(0, 3)} ${msg.code.slice(3)}`;
      document.getElementById('btn-pair-copy').hidden = false;
      startPairCountdown();
      break;
    }
    case 'pair-linked': {
      const exists = state.pairedDevices.some((d) => d.roomToken === msg.roomToken);
      if (!exists) {
        state.pairedDevices.push({
          pairKey: msg.pairKey,
          roomToken: msg.roomToken,
          name: msg.peer?.displayName || 'Device',
          deviceType: msg.peer?.deviceType || 'desktop',
          pairedAt: Date.now(),
        });
        savePairedDevices();
      }
      renderSavedPairs();
      document.getElementById('pair-code-input').value = '';
      document.getElementById('pair-error').hidden = true;
      closeModal('pair-modal');
      showToast(t('pair.success', { name: msg.peer?.displayName || 'Device' }));
      break;
    }
    case 'pair-error': {
      const errEl = document.getElementById('pair-error');
      const map = {
        'invalid-code': 'pair.invalid',
        'expired-code': 'pair.expired',
        'self-pair': 'pair.self',
        'rate-limit': 'pair.rateLimit',
      };
      errEl.textContent = t(map[msg.reason] || 'pair.expired');
      errEl.hidden = false;
      break;
    }
    case 'room-joined':
      state.activeRoom = msg.code;
      document.getElementById('room-error').hidden = true;
      document.getElementById('room-active-actions').hidden = false;
      updateConnectionBadge();
      closeModal('room-modal');
      showToast(t('room.joined', { code: msg.code }));
      break;
    case 'room-left':
      state.activeRoom = null;
      document.getElementById('room-active-actions').hidden = true;
      updateConnectionBadge();
      showToast(t('room.left'));
      break;
    case 'room-error': {
      const errEl = document.getElementById('room-error');
      errEl.textContent = t('room.invalid');
      errEl.hidden = false;
      break;
    }
    default:
      break;
  }
}

function startPairCountdown() {
  if (state.pairExpireTimer) window.clearInterval(state.pairExpireTimer);
  const tick = () => {
    const left = Math.max(0, Math.ceil((state.pairExpiresAt - Date.now()) / 1000));
    const timerEl = document.getElementById('pair-code-timer');
    if (left <= 0) {
      window.clearInterval(state.pairExpireTimer);
      state.pairExpireTimer = null;
      state.pairCode = null;
      timerEl.textContent = t('pair.expired');
      document.getElementById('pair-code-display').textContent = '——— ———';
      document.getElementById('btn-pair-copy').hidden = true;
    } else {
      timerEl.textContent = t('pair.expires', { s: left });
    }
  };
  tick();
  state.pairExpireTimer = window.setInterval(tick, 1000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('toast.copied'));
  } catch {
    showToast(text);
  }
}

function bindEvents() {
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close')));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && backdrop.id !== 'auth-modal' && backdrop.id !== 'offer-modal') {
        backdrop.hidden = true;
      }
    });
  });

  document.getElementById('btn-theme').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    lsSet(STORE_THEME, state.theme);
  });

  document.getElementById('btn-lang').addEventListener('click', () => {
    applyLang(state.lang === 'zh' ? 'en' : 'zh');
    lsSet(STORE_LANG, state.lang);
  });

  const openPair = () => {
    renderSavedPairs();
    openModal('pair-modal');
    if (!state.pairCode) wsSend({ type: 'pair-create' });
  };
  document.getElementById('btn-pair').addEventListener('click', openPair);
  document.getElementById('btn-empty-pair').addEventListener('click', openPair);
  document.getElementById('btn-pair-generate').addEventListener('click', () => {
    wsSend({ type: 'pair-create' });
  });
  document.getElementById('btn-pair-copy').addEventListener('click', () => {
    if (state.pairCode) void copyText(state.pairCode);
  });
  document.getElementById('pair-join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = document.getElementById('pair-code-input').value.trim();
    wsSend({ type: 'pair-join', code });
  });

  const openRoom = () => {
    document.getElementById('room-active-actions').hidden = !state.activeRoom;
    document.getElementById('room-code-input').value = state.activeRoom || '';
    openModal('room-modal');
  };
  document.getElementById('btn-room').addEventListener('click', openRoom);
  document.getElementById('btn-empty-room').addEventListener('click', openRoom);
  document.getElementById('room-join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = document.getElementById('room-code-input').value.trim();
    wsSend({ type: 'room-join', code });
  });
  document.getElementById('btn-room-leave').addEventListener('click', () => {
    wsSend({ type: 'room-leave' });
    closeModal('room-modal');
  });
  document.getElementById('btn-room-copy-link').addEventListener('click', () => {
    if (!state.activeRoom) return;
    const url = `${window.location.origin}/?room=${encodeURIComponent(state.activeRoom)}`;
    void copyText(url);
  });

  document.getElementById('btn-edit-name').addEventListener('click', () => {
    const current = document.getElementById('self-name').textContent || '';
    document.getElementById('rename-input').value = current;
    openModal('rename-modal');
    document.getElementById('rename-input').focus();
  });
  document.getElementById('rename-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = document.getElementById('rename-input').value.trim().slice(0, 32);
    if (!name) return;
    lsSet(STORE_NAME, name);
    document.getElementById('self-name').textContent = name;
    wsSend({ type: 'display-name', displayName: name });
    closeModal('rename-modal');
  });

  document.getElementById('file-input').addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (files.length && state.selectedPeerId) {
      void sendFilesToPeer(
        state.selectedPeerId,
        files.map((file) => ({ file, relPath: file.name })),
      );
    }
  });

  document.getElementById('folder-input').addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (files.length && state.selectedPeerId) {
      void sendFilesToPeer(
        state.selectedPeerId,
        files.map((file) => ({
          file,
          relPath: file.webkitRelativePath || file.name,
        })),
      );
    }
  });

  document.getElementById('text-send-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = document.getElementById('text-send-input').value;
    if (!text.trim() || !state.selectedPeerId) return;
    closeModal('text-send-modal');
    try {
      await getOrCreateSession(state.selectedPeerId).sendText(text);
      showToast(t('text.sent'));
    } catch (err) {
      showToast(t('progress.failed', { reason: err instanceof Error ? err.message : 'send' }));
    }
  });

  document.getElementById('btn-text-copy').addEventListener('click', () => {
    const text = document.getElementById('text-recv-content').textContent || '';
    void copyText(text);
  });

  document.getElementById('btn-progress-cancel').addEventListener('click', () => {
    if (state.activeTransferPeerId) {
      state.sessions.get(state.activeTransferPeerId)?.cancelActive();
    }
    closeModal('progress-modal');
  });

  document.getElementById('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = document.getElementById('auth-password-input').value;
    const errEl = document.getElementById('auth-error');
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    if (res.ok) {
      errEl.hidden = true;
      closeModal('auth-modal');
      connectWebSocket();
    } else if (res.status === 429) {
      errEl.textContent = t('auth.rateLimit');
      errEl.hidden = false;
    } else {
      errEl.textContent = t('auth.invalid');
      errEl.hidden = false;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop').forEach((m) => {
        if (!m.hidden && m.id !== 'auth-modal' && m.id !== 'offer-modal') {
          m.hidden = true;
        }
      });
    }
  });
}

async function init() {
  const savedTheme = lsGet(STORE_THEME);
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  applyTheme(savedTheme || (systemDark ? 'dark' : 'light'));

  const savedLang = lsGet(STORE_LANG);
  applyLang(savedLang || 'zh');

  bindEvents();

  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    const cfg = await res.json();
    state.iceServers = Array.isArray(cfg.iceServers) ? cfg.iceServers : [];
    if (cfg.authRequired && !cfg.authenticated) {
      openModal('auth-modal');
      document.getElementById('auth-password-input')?.focus();
      return;
    }
  } catch {
    // Proceed to WS attempt
  }
  connectWebSocket();
}

void init();

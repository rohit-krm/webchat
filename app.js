(() => {
  const MASTER_ACCESS_CODE = 'Voksa2026';
  const UNLOCK_KEY = 'beam_unlocked_v9';
  const ROOM_KEY = 'beam_room_v9';
  const DEV_ID_KEY = 'beam_dev_id_v9';

  const DB_NAME = 'BeamDb_v9';
  const STORE_MSGS = 'messages';
  const MAX_CACHE_BYTES = 100 * 1024 * 1024; // 100 MB Rolling Cap
  const MAX_LOCAL_FILE_BYTES = 20 * 1024 * 1024; // > 20 MB RAM-only (auto-deleted on browser close)
  const PASSCODE_FILE_THRESHOLD = 100 * 1024 * 1024; // > 100 MB asks passcode
  const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB Upper Cap (all file types allowed)
  const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 Days
  const CHUNK_SIZE = 64 * 1024;
  const MAX_MSGS_PER_SEC = 30;

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_MSGS)) {
          const store = db.createObjectStore(STORE_MSGS, { keyPath: 'id' });
          store.createIndex('ts', 'ts', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getSavedRoom() {
    try { return JSON.parse(localStorage.getItem(ROOM_KEY) || 'null'); } catch (_) { return null; }
  }

  function saveRoom(room) {
    const prev = getSavedRoom() || {};
    const next = { ...prev, ...room };
    localStorage.setItem(ROOM_KEY, JSON.stringify(next));
    return next;
  }

  function clearRoom() {
    localStorage.removeItem(ROOM_KEY);
  }

  async function saveMessageRecord(record) {
    const byteSize = record.blob ? record.blob.size : (record.text ? record.text.length * 2 : 128);
    if (record.kind === 'file' && byteSize > MAX_LOCAL_FILE_BYTES) return false;
    const db = await openDb();
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    tx.objectStore(STORE_MSGS).put({ ...record, byteSize });
    await new Promise((res) => (tx.oncomplete = res));
    await enforceRetentionAndCap();
    return true;
  }

  async function updateMessageTick(msgId, newTick) {
    const db = await openDb();
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    const store = tx.objectStore(STORE_MSGS);
    const req = store.get(msgId);
    req.onsuccess = () => {
      const item = req.result;
      if (item && (item.tick || 1) < newTick) {
        item.tick = newTick;
        store.put(item);
      }
    };
  }

  async function markOutgoingRead(msgIds = null) {
    const db = await openDb();
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    const store = tx.objectStore(STORE_MSGS);
    const req = store.openCursor();
    req.onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor) return;
      const m = cursor.value;
      if (m.dir === 'out' && (m.tick || 1) < 3 && (!msgIds || msgIds.includes(m.id))) {
        m.tick = 3;
        cursor.update(m);
      }
      cursor.continue();
    };
  }

  async function getAllMessages() {
    await enforceRetentionAndCap();
    const db = await openDb();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_MSGS, 'readonly');
      const req = tx.objectStore(STORE_MSGS).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.ts - b.ts));
    });
  }

  async function clearAllMessages() {
    const db = await openDb();
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    tx.objectStore(STORE_MSGS).clear();
    await new Promise((res) => (tx.oncomplete = res));
  }

  async function enforceRetentionAndCap() {
    const cutoffTs = Date.now() - RETENTION_MS;
    const db = await openDb();
    const allItems = await new Promise((resolve) => {
      const tx = db.transaction(STORE_MSGS, 'readonly');
      const req = tx.objectStore(STORE_MSGS).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.ts - b.ts));
    });

    let totalBytes = 0;
    const toDeleteIds = [];
    for (const item of allItems) {
      if (item.ts < cutoffTs) toDeleteIds.push(item.id);
      else totalBytes += item.byteSize || 128;
    }
    for (const item of allItems) {
      if (totalBytes <= MAX_CACHE_BYTES) break;
      if (!toDeleteIds.includes(item.id)) {
        toDeleteIds.push(item.id);
        totalBytes -= item.byteSize || 128;
      }
    }
    if (toDeleteIds.length > 0) {
      const tx = db.transaction(STORE_MSGS, 'readwrite');
      const store = tx.objectStore(STORE_MSGS);
      toDeleteIds.forEach((id) => store.delete(id));
    }
    return Math.max(0, totalBytes);
  }

  function getMyDeviceId() {
    let id = localStorage.getItem(DEV_ID_KEY);
    if (!id) {
      id = 'B-' + Math.random().toString(36).substring(2, 10).toUpperCase();
      localStorage.setItem(DEV_ID_KEY, id);
    }
    return id;
  }

  async function deriveRoomKey(roomId, secret) {
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('beam-room-' + roomId), iterations: 60000, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptPayload(key, arrayBuffer) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
    return { iv: Array.from(iv), data };
  }

  async function decryptPayload(key, ivArr, cipherBuf) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(ivArr) }, key, cipherBuf);
  }

  class BeamRtc {
    constructor(cb) {
      this.myDevId = getMyDeviceId();
      this.cb = cb;
      this.peer = null;
      this.conn = null;
      this.pairedDevId = null;
      this.incomingBuffers = new Map();
      this.rxTimestamps = [];
      this.lastDialAttempt = 0;
    }

    _allowRate() {
      const now = Date.now();
      this.rxTimestamps = this.rxTimestamps.filter((t) => now - t < 1000);
      if (this.rxTimestamps.length >= MAX_MSGS_PER_SEC) return false;
      this.rxTimestamps.push(now);
      return true;
    }

    start() {
      this._createPeer();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.wakeAndHeal();
      });
      window.addEventListener('focus', () => this.wakeAndHeal());
      window.addEventListener('online', () => this.wakeAndHeal());
      setInterval(() => this.syncConnection(), 1800);
    }

    wakeAndHeal() {
      if (!this.peer || this.peer.destroyed) { this._createPeer(); return; }
      if (this.peer.disconnected) { try { this.peer.reconnect(); } catch (_) {} }
      this.syncConnection();
    }

    _createPeer() {
      if (this.peer) { try { this.peer.destroy(); } catch (_) {} }
      this.conn = null;
      this.pairedDevId = null;

      const room = getSavedRoom();
      const regId = (room && room.role === 'host') ? `beam-h-${room.roomId}` : `beam-j-${this.myDevId}`;

      this.cb.onNetworkState('Connecting...');
      this.peer = new Peer(regId, {
        debug: 0,
        config: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:global.stun.twilio.com:3478' }
          ]
        }
      });

      this.peer.on('open', () => {
        this.cb.onNetworkState('Online');
        this.syncConnection(true);
      });

      this.peer.on('connection', (incomingConn) => {
        const roomNow = getSavedRoom();
        const senderDevId = incomingConn.metadata?.devId;
        const reqRoomId = incomingConn.metadata?.roomId;

        if (!roomNow || reqRoomId !== roomNow.roomId || !senderDevId || senderDevId === this.myDevId) {
          incomingConn.close();
          return;
        }
        if (this.pairedDevId && this.pairedDevId !== senderDevId) {
          incomingConn.close();
          return;
        }
        if (this.conn && this.conn.open && this.conn !== incomingConn) {
          this.conn.close();
        }
        this._bindConnection(incomingConn, roomNow);
      });

      this.peer.on('disconnected', () => {
        this.cb.onNetworkState('Reconnecting...');
        try { this.peer.reconnect(); } catch (_) {}
      });

      this.peer.on('error', () => {
        this.cb.onNetworkState('Offline');
      });
    }

    syncConnection(force = false) {
      if (!this.peer || !this.peer.open || this.peer.disconnected || this.peer.destroyed) return;
      const room = getSavedRoom();
      if (!room || !room.roomId) return;
      if (this.conn && this.conn.open && this.pairedDevId) return;

      if (room.role === 'joiner') {
        const now = Date.now();
        if (!force && now - this.lastDialAttempt < 1700) return;
        this.lastDialAttempt = now;
        try {
          if (this.conn && !this.conn.open) {
            try { this.conn.close(); } catch (_) {}
          }
          const c = this.peer.connect(`beam-h-${room.roomId}`, {
            reliable: true,
            metadata: { devId: this.myDevId, roomId: room.roomId }
          });
          this._bindConnection(c, room);
        } catch (_) {}
      }
    }

    rebuildForRoom() {
      this._createPeer();
    }

    async _bindConnection(c, room) {
      c.on('open', async () => {
        const r = getSavedRoom();
        if (!r || r.roomId !== room.roomId) { c.close(); return; }
        const key = await deriveRoomKey(r.roomId, r.secret);
        const token = await encryptPayload(key, new TextEncoder().encode(`AUTH:${r.roomId}:${this.myDevId}`));
        c.send({ type: 'room_auth', devId: this.myDevId, iv: token.iv, data: token.data });
      });

      c.on('data', async (pkt) => {
        if (!this._allowRate()) return;
        const r = getSavedRoom();
        if (!r || r.roomId !== room.roomId) { c.close(); return; }
        const key = await deriveRoomKey(r.roomId, r.secret);

        if (pkt.type === 'ack_delivered') { this.cb.onMessageDelivered(pkt.msgId); return; }
        if (pkt.type === 'ack_read') { this.cb.onMessagesRead(pkt.msgIds); return; }
        if (pkt.type === 'typing' && this.pairedDevId) { this.cb.onPeerTyping(!!pkt.active); return; }

        try {
          if (pkt.type === 'room_auth') {
            const plain = await decryptPayload(key, pkt.iv, pkt.data);
            const str = new TextDecoder().decode(plain);
            const prefix = `AUTH:${r.roomId}:`;
            if (!str.startsWith(prefix)) { c.close(); return; }
            const remoteId = str.slice(prefix.length);

            if (this.pairedDevId && this.pairedDevId !== remoteId) { c.close(); return; }
            this.pairedDevId = remoteId;
            this.conn = c;
            this.cb.onPeerStatusChanged(true);

            if (!pkt.isAck) {
              const reply = await encryptPayload(key, new TextEncoder().encode(`AUTH:${r.roomId}:${this.myDevId}`));
              c.send({ type: 'room_auth', devId: this.myDevId, iv: reply.iv, data: reply.data, isAck: true });
            }
            return;
          }

          if (!this.pairedDevId) return;

          if (pkt.type === 'text') {
            const plain = await decryptPayload(key, pkt.iv, pkt.data);
            const text = new TextDecoder().decode(plain);
            c.send({ type: 'ack_delivered', msgId: pkt.id });
            this.cb.onIncomingText({ id: pkt.id, text, ts: pkt.ts });
          }

          if (pkt.type === 'file_start') {
            if ((pkt.size || 0) > MAX_FILE_BYTES) { c.close(); return; }
            this.incomingBuffers.set(pkt.id, {
              chunks: new Array(pkt.totalChunks), received: 0, total: pkt.totalChunks,
              name: pkt.name, size: pkt.size, mime: pkt.mime, ts: pkt.ts
            });
          } else if (pkt.type === 'file_chunk') {
            const entry = this.incomingBuffers.get(pkt.id);
            if (!entry) return;
            const plainChunk = await decryptPayload(key, pkt.iv, pkt.data);
            entry.chunks[pkt.index] = plainChunk;
            entry.received++;

            if (entry.received === entry.total) {
              this.incomingBuffers.delete(pkt.id);
              const blob = new Blob(entry.chunks, { type: entry.mime });
              c.send({ type: 'ack_delivered', msgId: pkt.id });
              this.cb.onIncomingFile({
                id: pkt.id, name: entry.name, size: entry.size, mime: entry.mime, blob, ts: entry.ts
              });
            }
          }
        } catch (_) {
          c.close();
        }
      });

      c.on('close', () => {
        if (this.conn === c) {
          this.conn = null;
          this.pairedDevId = null;
          this.cb.onPeerTyping(false);
          this.cb.onPeerStatusChanged(false);
        }
      });
    }

    isPeerOnline() {
      return !!(this.conn && this.conn.open && this.pairedDevId);
    }

    sendTypingState(active) {
      if (!this.isPeerOnline()) return;
      try { this.conn.send({ type: 'typing', active: !!active }); } catch (_) {}
    }

    async sendEncryptedText(msgObj) {
      if (!this.isPeerOnline()) return false;
      const room = getSavedRoom();
      const key = await deriveRoomKey(room.roomId, room.secret);
      const enc = await encryptPayload(key, new TextEncoder().encode(msgObj.text));
      this.conn.send({ type: 'text', id: msgObj.id, ts: msgObj.ts, iv: enc.iv, data: enc.data });
      return true;
    }

    async sendEncryptedFile(fileObj, onProgress) {
      if (!this.isPeerOnline()) return false;
      const room = getSavedRoom();
      const key = await deriveRoomKey(room.roomId, room.secret);

      const buffer = await fileObj.blob.arrayBuffer();
      const totalChunks = Math.max(1, Math.ceil(buffer.byteLength / CHUNK_SIZE));
      const dc = this.conn.dataChannel;
      if (dc) dc.bufferedAmountLowThreshold = 256 * 1024;

      this.conn.send({
        type: 'file_start', id: fileObj.id, name: fileObj.name,
        size: fileObj.size, mime: fileObj.mime, ts: fileObj.ts, totalChunks
      });

      for (let i = 0; i < totalChunks; i++) {
        if (!this.isPeerOnline()) return false;
        if (dc && dc.bufferedAmount > 1024 * 1024) {
          await new Promise((resolve) => {
            const onLow = () => { dc.removeEventListener('bufferedamountlow', onLow); resolve(); };
            dc.addEventListener('bufferedamountlow', onLow);
          });
        }
        const slice = buffer.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        const enc = await encryptPayload(key, slice);
        this.conn.send({ type: 'file_chunk', id: fileObj.id, index: i, iv: enc.iv, data: enc.data });
        if (onProgress) onProgress(Math.round(((i + 1) / totalChunks) * 100));
      }
      return true;
    }

    sendReadAck(msgIds) {
      if (!this.isPeerOnline() || !msgIds.length) return;
      this.conn.send({ type: 'ack_read', msgIds });
    }
  }

  function showToast(text) {
    const el = document.getElementById('toastBox');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function formatBytes(b) {
    if (!b) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'], i = Math.floor(Math.log(b) / Math.log(1024));
    return (b / Math.pow(1024, i)).toFixed(1) + ' ' + u[i];
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  function getTickSvg(state) {
    if (state === 1) {
      return `<svg class="tick-svg" viewBox="0 0 16 11" fill="none"><path d="M11.5 1L4.8 9.2L1.5 6" stroke="#8696a0" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    const color = state === 3 ? '#34b7f1' : '#8696a0';
    return `<svg class="tick-svg" viewBox="0 0 18 11" fill="none"><path d="M11.5 1L4.8 9.2L1.5 6" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M16.5 1L9.8 9.2L8.2 7.5" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  async function copyImagesToClipboard(imageRecords) {
    if (!imageRecords.length) return;
    try {
      let copied = 0;
      for (let i = 0; i < imageRecords.length; i++) {
        const rec = imageRecords[i];
        const blob = rec.blob || (await (await fetch(rec.url || rec._objectUrl)).blob());
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
        const pngBlob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        copied++;
        if (i < imageRecords.length - 1) await new Promise((r) => setTimeout(r, 350));
      }
      showToast(copied > 1 ? `${copied} photos copied` : 'Copied');
    } catch (_) {
      showToast('Clipboard blocked');
    }
  }

  function generateVideoThumbnail(videoUrl, imgElement) {
    const tempVid = document.createElement('video');
    tempVid.src = videoUrl;
    tempVid.muted = true;
    tempVid.playsInline = true;
    tempVid.preload = 'auto';
    tempVid.onloadeddata = () => { try { tempVid.currentTime = Math.min(0.4, (tempVid.duration || 1) / 2); } catch (_) {} };
    tempVid.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = tempVid.videoWidth || 320;
        canvas.height = tempVid.videoHeight || 320;
        canvas.getContext('2d').drawImage(tempVid, 0, 0, canvas.width, canvas.height);
        imgElement.src = canvas.toDataURL('image/jpeg', 0.82);
      } catch (_) {}
      tempVid.src = '';
    };
  }

  function appendBubbleToStream(msg, handlers) {
    const stream = document.getElementById('chatStream');
    const row = document.createElement('div');
    row.className = `msg-row ${msg.dir}`;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const mime = msg.mime || '';
    const isPhoto = msg.kind === 'file' && mime.startsWith('image/');
    const isVideo = msg.kind === 'file' && mime.startsWith('video/');

    if (msg.kind === 'text') {
      const txt = document.createElement('div');
      txt.textContent = msg.text;
      bubble.appendChild(txt);
    } else if (isPhoto || isVideo) {
      bubble.classList.add('media-bubble');
      const url = msg.blob ? URL.createObjectURL(msg.blob) : msg.url;
      msg._objectUrl = url;

      const card = document.createElement('div');
      card.className = 'square-media-card';

      const progBadge = document.createElement('div');
      progBadge.id = `prog-${msg.id}`;
      progBadge.className = 'transfer-badge hidden';
      progBadge.textContent = '0%';
      card.appendChild(progBadge);

      if (isPhoto) {
        const img = document.createElement('img');
        img.src = url;
        img.loading = 'lazy';
        card.appendChild(img);
      } else {
        const thumbImg = document.createElement('img');
        thumbImg.alt = 'Video';
        card.appendChild(thumbImg);
        generateVideoThumbnail(url, thumbImg);

        const playBadge = document.createElement('div');
        playBadge.className = 'video-center-play';
        playBadge.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
        card.appendChild(playBadge);
      }

      const bottomBar = document.createElement('div');
      bottomBar.className = 'media-bottom-bar';
      const ramTag = msg.ramOnly ? ' • RAM' : '';
      bottomBar.innerHTML = `<span class="media-size-pill">${formatBytes(msg.size)}${ramTag}</span>`;

      const btnGroup = document.createElement('div');
      btnGroup.className = 'media-quick-btns';

      if (isPhoto) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'media-mini-btn';
        copyBtn.title = 'Quick Copy';
        copyBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
        copyBtn.onclick = (e) => { e.stopPropagation(); copyImagesToClipboard([msg]); };
        btnGroup.appendChild(copyBtn);
      }

      if (url) {
        const dlBtn = document.createElement('a');
        dlBtn.className = 'media-mini-btn';
        dlBtn.href = url;
        dlBtn.download = msg.name || (isPhoto ? 'photo.png' : 'video.mp4');
        dlBtn.title = 'Download';
        dlBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
        dlBtn.onclick = (e) => e.stopPropagation();
        btnGroup.appendChild(dlBtn);
      }

      bottomBar.appendChild(btnGroup);
      card.appendChild(bottomBar);
      bubble.appendChild(card);
    } else {
      const url = msg.blob ? URL.createObjectURL(msg.blob) : msg.url;
      const ext = (msg.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
      const ramTag = msg.ramOnly ? ' • RAM' : '';
      const doc = document.createElement('div');
      doc.className = 'doc-card';
      doc.innerHTML = `
        <div class="doc-badge">${escapeHtml(ext)}</div>
        <div class="doc-info">
          <div class="doc-name">${escapeHtml(msg.name)}</div>
          <div class="doc-size">${formatBytes(msg.size)}${ramTag}</div>
        </div>
        ${url ? `<a class="dl-link" href="${url}" download="${escapeHtml(msg.name)}" title="Download">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </a>` : ''}
      `;
      bubble.appendChild(doc);
    }

    const checkBadge = document.createElement('div');
    checkBadge.className = 'select-check-badge hidden';
    checkBadge.textContent = '✓';
    bubble.appendChild(checkBadge);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const timeStr = new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.innerHTML = `<span>${timeStr}</span>` + (msg.dir === 'out' ? `<span id="tick-${msg.id}" class="msg-tick" data-state="${msg.tick || 1}">${getTickSvg(msg.tick || 1)}</span>` : '');
    bubble.appendChild(meta);

    let pressTimer = null, didLongPress = false;
    const startHold = () => {
      didLongPress = false;
      pressTimer = setTimeout(() => { didLongPress = true; handlers.onToggleSelect(msg, bubble, checkBadge); }, 420);
    };
    const cancelHold = () => clearTimeout(pressTimer);

    bubble.addEventListener('touchstart', startHold, { passive: true });
    bubble.addEventListener('touchend', cancelHold);
    bubble.addEventListener('touchmove', cancelHold);
    bubble.addEventListener('contextmenu', (e) => { e.preventDefault(); handlers.onToggleSelect(msg, bubble, checkBadge); });
    bubble.addEventListener('click', () => {
      if (didLongPress) return;
      if (handlers.isSelectionActive()) handlers.onToggleSelect(msg, bubble, checkBadge);
      else if (isPhoto || isVideo) handlers.onOpenLightbox(msg, isVideo);
    });

    row.appendChild(bubble);
    stream.appendChild(row);
    stream.scrollTop = stream.scrollHeight;
  }

  function setTransferProgressUI(msgId, pct) {
    const el = document.getElementById(`prog-${msgId}`);
    if (!el) return;
    if (pct >= 100) el.classList.add('hidden');
    else { el.classList.remove('hidden'); el.textContent = `${pct}%`; }
  }

  function setBubbleTickUI(msgId, state) {
    const el = document.getElementById(`tick-${msgId}`);
    if (el && Number(el.dataset.state) < state) {
      el.dataset.state = state;
      el.innerHTML = getTickSvg(state);
    }
  }

  let rtc = null, currentShareUrl = '', scanStream = null, scanRafId = null;
  let typingTimeout = null, peerIsTyping = false, pendingLargeFiles = [];
  const unreadIncomingIds = new Set(), ramOnlyMessages = [], selectedRecords = new Map();
  let lightboxCurrentMsg = null, recognition = null, isListening = false, manualStop = false, voiceBuffer = '';

  function initApp() {
    enforceRetentionAndCap().catch(() => {});
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        const stream = document.getElementById('chatStream');
        if (stream) stream.scrollTop = stream.scrollHeight;
      });
    }

    const params = new URLSearchParams(location.search);
    if (params.get('key') === MASTER_ACCESS_CODE) localStorage.setItem(UNLOCK_KEY, '1');

    if (localStorage.getItem(UNLOCK_KEY) !== '1') {
      document.getElementById('accessModal').classList.remove('hidden');
      document.getElementById('btnUnlockMaster').onclick = () => {
        if (document.getElementById('inpMasterCode').value.trim() === MASTER_ACCESS_CODE) {
          localStorage.setItem(UNLOCK_KEY, '1');
          document.getElementById('accessModal').classList.add('hidden');
          bootApp(params);
        } else showToast('Wrong passcode');
      };
      return;
    }
    bootApp(params);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }

  function bootApp(params) {
    const joinRoomId = (params.get('room') || '').trim();
    const joinSecret = (params.get('s') || '').trim();
    if (joinRoomId && joinSecret) {
      saveRoom({ roomId: joinRoomId, secret: joinSecret, role: 'joiner' });
      history.replaceState({}, '', '/');
    }

    rtc = new BeamRtc({
      onNetworkState: (st) => {
        const top = document.getElementById('lblNetStatusTop');
        if (top) top.textContent = st;
      },
      onPeerStatusChanged: async (isOnline) => {
        updateRoomHeader();
        if (isOnline) {
          stopScanner();
          document.getElementById('qrBoxWrap').classList.add('hidden');
          document.getElementById('connectedQrModal').classList.add('hidden');
          await showChatScreen();
          if (document.visibilityState === 'visible') flushReadReceipts();
        }
      },
      onPeerTyping: (isTyping) => {
        peerIsTyping = isTyping;
        updateRoomHeader();
      },
      onIncomingText: async (pkt) => {
        const msg = { id: pkt.id, kind: 'text', text: pkt.text, dir: 'in', ts: pkt.ts };
        await saveMessageRecord(msg);
        appendBubbleToStream(msg, bubbleHandlers);
        if (document.visibilityState === 'visible') rtc.sendReadAck([pkt.id]);
        else unreadIncomingIds.add(pkt.id);
      },
      onIncomingFile: async (pkt) => {
        const isLargeRamOnly = (pkt.size || 0) > MAX_LOCAL_FILE_BYTES;
        const msg = {
          id: pkt.id, kind: 'file', name: pkt.name, size: pkt.size,
          mime: pkt.mime, blob: pkt.blob, dir: 'in', ts: pkt.ts, ramOnly: isLargeRamOnly
        };
        if (isLargeRamOnly) ramOnlyMessages.push(msg);
        else await saveMessageRecord(msg);
        appendBubbleToStream(msg, bubbleHandlers);
        if (document.visibilityState === 'visible') rtc.sendReadAck([pkt.id]);
        else unreadIncomingIds.add(pkt.id);
      },
      onMessageDelivered: async (msgId) => { await updateMessageTick(msgId, 2); setBubbleTickUI(msgId, 2); },
      onMessagesRead: async (msgIds) => {
        await markOutgoingRead(msgIds);
        if (Array.isArray(msgIds)) msgIds.forEach((id) => setBubbleTickUI(id, 3));
      }
    });

    rtc.start();
    setupUIEvents();
    setupVoiceMic();

    if (getSavedRoom()) showChatScreen();
    else showQrScreen();
  }

  function showQrScreen() {
    document.getElementById('chatScreen').classList.add('hidden');
    document.getElementById('qrScreen').classList.remove('hidden');
  }

  async function showChatScreen() {
    const room = getSavedRoom();
    if (!room) { showQrScreen(); return; }
    stopScanner();
    document.getElementById('qrScreen').classList.add('hidden');
    document.getElementById('connectedQrModal').classList.add('hidden');
    document.getElementById('chatScreen').classList.remove('hidden');
    updateRoomHeader();

    const stream = document.getElementById('chatStream');
    stream.innerHTML = '';
    const diskMsgs = await getAllMessages();
    [...diskMsgs, ...ramOnlyMessages].sort((a, b) => a.ts - b.ts).forEach((m) => appendBubbleToStream(m, bubbleHandlers));
    flushReadReceipts();
    rtc.syncConnection(true);
  }

  function updateRoomHeader() {
    const room = getSavedRoom();
    if (!room) return;
    const connected = rtc && rtc.isPeerOnline();
    const title = (room.peerName && room.peerName.trim()) ? room.peerName.trim() : 'Beam';
    document.getElementById('chatRoomTitle').textContent = title;
    document.getElementById('peerAvatarLetter').textContent = title.charAt(0).toUpperCase();

    const sub = document.getElementById('chatRoomSub');
    if (!connected) { sub.textContent = 'Offline'; sub.className = 'peer-sub'; }
    else if (peerIsTyping) { sub.textContent = 'typing...'; sub.className = 'peer-sub online'; }
    else { sub.textContent = 'Connected'; sub.className = 'peer-sub online'; }
    document.getElementById('chatOnlineDot').className = connected ? 'status-dot online' : 'status-dot';
  }

  function buildRoomShareUrl(room) {
    return `${location.origin}/?key=${encodeURIComponent(MASTER_ACCESS_CODE)}&room=${encodeURIComponent(room.roomId)}&s=${encodeURIComponent(room.secret)}`;
  }

  function createRoomQr() {
    stopScanner();
    const roomId = Math.random().toString(36).substring(2, 10).toUpperCase();
    const secret = Math.random().toString(36).substring(2, 14) + Math.random().toString(36).substring(2, 8);
    const room = saveRoom({ roomId, secret, role: 'host' });
    rtc.rebuildForRoom();

    currentShareUrl = buildRoomShareUrl(room);
    const container = document.getElementById('qrCodeContainer');
    container.innerHTML = '';
    new QRCode(container, { text: currentShareUrl, width: 210, height: 210, correctLevel: QRCode.CorrectLevel.M });
    document.getElementById('scannerWrap').classList.add('hidden');
    document.getElementById('qrBoxWrap').classList.remove('hidden');
  }

  function openConnectedQrView() {
    const room = getSavedRoom();
    if (!room) return;
    currentShareUrl = buildRoomShareUrl(room);
    const container = document.getElementById('connectedQrContainer');
    container.innerHTML = '';
    new QRCode(container, { text: currentShareUrl, width: 200, height: 200, correctLevel: QRCode.CorrectLevel.M });
    document.getElementById('connectedQrModal').classList.remove('hidden');
  }

  async function startScanner() {
    document.getElementById('qrBoxWrap').classList.add('hidden');
    document.getElementById('scannerWrap').classList.remove('hidden');
    const video = document.getElementById('qrVideo');

    try {
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      video.srcObject = scanStream;
      await video.play();

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const tick = () => {
        if (!scanStream) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(imgData.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
          if (code && code.data) { handleScannedQr(code.data); return; }
        }
        scanRafId = requestAnimationFrame(tick);
      };
      scanRafId = requestAnimationFrame(tick);
    } catch (_) {
      showToast('Camera blocked');
      stopScanner();
    }
  }

  function stopScanner() {
    if (scanRafId) { cancelAnimationFrame(scanRafId); scanRafId = null; }
    if (scanStream) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; }
    const video = document.getElementById('qrVideo');
    if (video) video.srcObject = null;
    document.getElementById('scannerWrap').classList.add('hidden');
  }

  function handleScannedQr(raw) {
    stopScanner();
    try {
      const parsed = new URL(raw);
      const roomId = (parsed.searchParams.get('room') || '').trim();
      const secret = (parsed.searchParams.get('s') || '').trim();
      if (!roomId || !secret) return showToast('Invalid QR');
      saveRoom({ roomId, secret, role: 'joiner' });
      rtc.rebuildForRoom();
      showChatScreen();
    } catch (_) {
      showToast('Invalid QR');
    }
  }

  const bubbleHandlers = {
    isSelectionActive: () => selectedRecords.size > 0,
    onToggleSelect: (msg, bubbleEl, checkEl) => {
      if (selectedRecords.has(msg.id)) {
        selectedRecords.delete(msg.id);
        bubbleEl.classList.remove('selected');
        checkEl.classList.add('hidden');
      } else {
        selectedRecords.set(msg.id, { msg, bubbleEl, checkEl });
        bubbleEl.classList.add('selected');
        checkEl.classList.remove('hidden');
      }
      updateSelectionBarUI();
    },
    onOpenLightbox: (msg, isVideo) => openMediaLightbox(msg, isVideo)
  };

  function updateSelectionBarUI() {
    const bar = document.getElementById('copyBar');
    if (selectedRecords.size === 0) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    document.getElementById('lblSelectedCount').textContent = `${selectedRecords.size} selected`;
    const items = Array.from(selectedRecords.values()).map((x) => x.msg);
    const photoCount = items.filter((m) => m.kind === 'file' && (m.mime || '').startsWith('image/')).length;
    document.getElementById('lblCopyBtnText').textContent = photoCount > 1 ? `Copy (${photoCount})` : 'Copy';
  }

  function clearAllSelections() {
    selectedRecords.forEach(({ bubbleEl, checkEl }) => {
      bubbleEl.classList.remove('selected');
      checkEl.classList.add('hidden');
    });
    selectedRecords.clear();
    updateSelectionBarUI();
  }

  function openMediaLightbox(msg, isVideo) {
    lightboxCurrentMsg = msg;
    const url = msg._objectUrl || (msg.blob ? URL.createObjectURL(msg.blob) : msg.url);
    const imgEl = document.getElementById('lightboxImg');
    const vidEl = document.getElementById('lightboxVid');
    const copyBtn = document.getElementById('btnLightboxCopy');
    const dlBtn = document.getElementById('btnLightboxDownload');

    document.getElementById('lightboxSizeBadge').textContent = formatBytes(msg.size);
    dlBtn.href = url;
    dlBtn.download = msg.name || (isVideo ? 'video.mp4' : 'photo.png');

    if (isVideo) {
      imgEl.classList.add('hidden');
      copyBtn.classList.add('hidden');
      vidEl.src = url;
      vidEl.classList.remove('hidden');
      vidEl.play().catch(() => {});
    } else {
      vidEl.pause();
      vidEl.classList.add('hidden');
      copyBtn.classList.remove('hidden');
      imgEl.src = url;
      imgEl.classList.remove('hidden');
    }
    document.getElementById('mediaLightbox').classList.remove('hidden');
  }

  function closeMediaLightbox() {
    const vidEl = document.getElementById('lightboxVid');
    vidEl.pause();
    vidEl.src = '';
    document.getElementById('mediaLightbox').classList.add('hidden');
    lightboxCurrentMsg = null;
  }

  function flushReadReceipts() {
    if (document.visibilityState !== 'visible') return;
    if (unreadIncomingIds.size > 0) {
      rtc.sendReadAck(Array.from(unreadIncomingIds));
      unreadIncomingIds.clear();
    }
  }

  function openRenameDialog() {
    const room = getSavedRoom();
    if (!room) return;
    document.getElementById('inpPeerName').value = room.peerName || '';
    document.getElementById('renameModal').classList.remove('hidden');
    document.getElementById('inpPeerName').focus();
  }

  async function handleOneClickPaste() {
    if (!rtc.isPeerOnline()) return showToast('Offline');
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = imgType.split('/')[1] || 'png';
            await queueOrSendFiles([new File([blob], `paste-${Date.now()}.${ext}`, { type: imgType })]);
            return;
          }
          if (item.types.includes('text/plain')) {
            const textBlob = await item.getType('text/plain');
            const txt = (await textBlob.text()).trim();
            if (txt) { await sendTextDirect(txt); return; }
          }
        }
      }
      if (navigator.clipboard && navigator.clipboard.readText) {
        const txt = (await navigator.clipboard.readText()).trim();
        if (txt) { await sendTextDirect(txt); return; }
      }
      showToast('Clipboard empty');
    } catch (_) {
      showToast('Paste blocked');
    }
  }

  function setupUIEvents() {
    document.getElementById('btnCreateQr').onclick = createRoomQr;
    document.getElementById('btnNewQr').onclick = createRoomQr;
    document.getElementById('btnScanQr').onclick = startScanner;
    document.getElementById('btnStopScan').onclick = stopScanner;

    const copyLinkFn = () => {
      if (!currentShareUrl) return;
      navigator.clipboard.writeText(currentShareUrl);
      showToast('Link copied');
    };
    document.getElementById('btnCopyRoomLink').onclick = copyLinkFn;
    document.getElementById('btnCopyConnectedLink').onclick = copyLinkFn;
    document.getElementById('btnCloseConnectedQr').onclick = () => {
      document.getElementById('connectedQrModal').classList.add('hidden');
    };

    document.getElementById('btnEditPeerName').onclick = openRenameDialog;
    document.getElementById('btnMenuRename').onclick = openRenameDialog;
    document.getElementById('btnCancelRename').onclick = () => document.getElementById('renameModal').classList.add('hidden');
    document.getElementById('btnSaveRename').onclick = () => {
      saveRoom({ peerName: document.getElementById('inpPeerName').value.trim() });
      document.getElementById('renameModal').classList.add('hidden');
      updateRoomHeader();
      showToast('Saved');
    };

    const chatDd = document.getElementById('chatDropdown');
    document.getElementById('btnChatMenu').onclick = (e) => { e.stopPropagation(); chatDd.classList.toggle('hidden'); };
    document.body.onclick = () => chatDd.classList.add('hidden');

    document.getElementById('btnShowRoomQr').onclick = openConnectedQrView;

    document.getElementById('btnClearThisChat').onclick = async () => {
      clearAllSelections();
      ramOnlyMessages.length = 0;
      await clearAllMessages();
      document.getElementById('chatStream').innerHTML = '';
      showToast('Cleared');
    };

    document.getElementById('btnUnpairRoom').onclick = async () => {
      clearAllSelections();
      stopVoiceMic();
      stopScanner();
      rtc.sendTypingState(false);
      ramOnlyMessages.length = 0;
      await clearAllMessages();
      clearRoom();
      document.getElementById('qrBoxWrap').classList.add('hidden');
      rtc.rebuildForRoom();
      showQrScreen();
    };

    document.getElementById('btnCancelCopy').onclick = clearAllSelections;
    document.getElementById('btnConfirmCopy').onclick = async () => {
      const items = Array.from(selectedRecords.values()).map((x) => x.msg);
      const photos = items.filter((m) => m.kind === 'file' && (m.mime || '').startsWith('image/'));
      const texts = items.filter((m) => m.kind === 'text').map((m) => m.text);
      if (photos.length > 0) await copyImagesToClipboard(photos);
      else if (texts.length > 0) { await navigator.clipboard.writeText(texts.join('\n')); showToast('Copied'); }
      clearAllSelections();
    };

    document.getElementById('btnLightboxClose').onclick = closeMediaLightbox;
    document.getElementById('btnLightboxCopy').onclick = () => { if (lightboxCurrentMsg) copyImagesToClipboard([lightboxCurrentMsg]); };
    document.getElementById('btnQuickPaste').onclick = handleOneClickPaste;

    document.getElementById('btnCancelLargeFile').onclick = () => {
      pendingLargeFiles = [];
      document.getElementById('inpLargeFileCode').value = '';
      document.getElementById('largeFileAuthModal').classList.add('hidden');
    };
    document.getElementById('btnConfirmLargeFile').onclick = async () => {
      if (document.getElementById('inpLargeFileCode').value.trim() !== MASTER_ACCESS_CODE) return showToast('Wrong passcode');
      document.getElementById('inpLargeFileCode').value = '';
      document.getElementById('largeFileAuthModal').classList.add('hidden');
      const batch = [...pendingLargeFiles];
      pendingLargeFiles = [];
      for (const f of batch) await executeSingleFileSend(f);
    };

    const inp = document.getElementById('msgInput');
    inp.oninput = () => {
      updateFabIcon();
      rtc.sendTypingState(true);
      clearTimeout(typingTimeout);
      typingTimeout = setTimeout(() => rtc.sendTypingState(false), 1600);
    };
    inp.onfocus = () => {
      setTimeout(() => { const stream = document.getElementById('chatStream'); if (stream) stream.scrollTop = stream.scrollHeight; }, 120);
    };
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); handleFabClick(true); } };
    document.getElementById('fabMicSend').onclick = (e) => { e.preventDefault(); handleFabClick(true); };

    document.getElementById('btnPickFiles').onclick = () => {
      document.getElementById('fileFolderPicker').click();
    };
    document.getElementById('btnOpenCamera').onclick = () => {
      document.getElementById('cameraCapturePicker').click();
    };

    const onFilesChosen = async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) await queueOrSendFiles(files);
    };
    document.getElementById('fileFolderPicker').onchange = onFilesChosen;
    document.getElementById('cameraCapturePicker').onchange = onFilesChosen;

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { stopVoiceMic(); rtc.sendTypingState(false); }
      else if (document.visibilityState === 'visible') flushReadReceipts();
    });
  }

  async function queueOrSendFiles(files) {
    if (!getSavedRoom()) return;
    if (!rtc.isPeerOnline()) return showToast('Wait for Connected');

    const regularFiles = [];
    const over100MbFiles = [];

    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        showToast('Max 1 GB allowed');
        continue;
      }
      if (file.size > PASSCODE_FILE_THRESHOLD) over100MbFiles.push(file);
      else regularFiles.push(file);
    }

    for (const f of regularFiles) await executeSingleFileSend(f);

    if (over100MbFiles.length > 0) {
      pendingLargeFiles = over100MbFiles;
      document.getElementById('inpLargeFileCode').value = '';
      document.getElementById('largeFileAuthModal').classList.remove('hidden');
      document.getElementById('inpLargeFileCode').focus();
    }
  }

  async function executeSingleFileSend(file) {
    if (!rtc.isPeerOnline()) return showToast('Offline');
    const mime = file.type || 'application/octet-stream';
    const isLargeRamOnly = file.size > MAX_LOCAL_FILE_BYTES;

    const msg = {
      id: `f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'file', name: file.name, size: file.size,
      mime, blob: file, dir: 'out', ts: Date.now(), tick: 1, ramOnly: isLargeRamOnly
    };

    if (isLargeRamOnly) ramOnlyMessages.push(msg);
    else await saveMessageRecord(msg);

    appendBubbleToStream(msg, bubbleHandlers);
    const sent = await rtc.sendEncryptedFile(msg, (pct) => setTransferProgressUI(msg.id, pct));
    if (!sent) showToast('Transfer stopped');
  }

  async function sendTextDirect(text) {
    if (!getSavedRoom() || !rtc.isPeerOnline()) return showToast('Offline');
    rtc.sendTypingState(false);
    const msg = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, kind: 'text', text, dir: 'out', ts: Date.now(), tick: 1 };
    await saveMessageRecord(msg);
    appendBubbleToStream(msg, bubbleHandlers);
    await rtc.sendEncryptedText(msg);
  }

  async function sendTextMessage(keepKeyboardOpen = true) {
    stopVoiceMic();
    if (!getSavedRoom() || !rtc.isPeerOnline()) return showToast('Offline');
    const inp = document.getElementById('msgInput');
    const text = inp.value.trim();
    if (!text) return;
    inp.value = '';
    voiceBuffer = '';
    updateFabIcon();
    if (keepKeyboardOpen) inp.focus();
    await sendTextDirect(text);
  }

  function updateFabIcon() {
    const hasText = document.getElementById('msgInput').value.trim().length > 0;
    document.getElementById('svgMic').classList.toggle('hidden', isListening || hasText);
    document.getElementById('svgStop').classList.toggle('hidden', !isListening);
    document.getElementById('svgSend').classList.toggle('hidden', isListening || !hasText);
  }

  function setWaveformVisible(show) {
    document.getElementById('msgInput').classList.toggle('hidden', show);
    document.getElementById('btnQuickPaste').classList.toggle('hidden', show);
    document.getElementById('btnPickFiles').classList.toggle('hidden', show);
    document.getElementById('btnOpenCamera').classList.toggle('hidden', show);
    document.getElementById('waveformBox').classList.toggle('hidden', !show);
  }

  function handleFabClick(keepKeyboard = false) {
    if (isListening) { stopVoiceMic(); return; }
    if (document.getElementById('msgInput').value.trim().length > 0) sendTextMessage(keepKeyboard);
    else startVoiceMic();
  }

  function setupVoiceMic() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    recognition = new SR();
    recognition.lang = 'hi-IN';
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onstart = () => {
      isListening = true;
      document.getElementById('fabMicSend').classList.add('recording');
      setWaveformVisible(true);
      updateFabIcon();
    };

    recognition.onresult = (e) => {
      let finalPart = '', interimPart = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalPart += t + ' ';
        else interimPart += t;
      }
      if (finalPart) voiceBuffer = (voiceBuffer + ' ' + finalPart).trim();
      document.getElementById('msgInput').value = (voiceBuffer + ' ' + interimPart).trim();
    };

    recognition.onend = () => {
      if (!manualStop && document.visibilityState === 'visible') {
        try { recognition.start(); return; } catch (_) {}
      }
      isListening = false;
      document.getElementById('fabMicSend').classList.remove('recording');
      setWaveformVisible(false);
      updateFabIcon();
    };
  }

  function startVoiceMic() {
    if (!recognition) return showToast('Voice unsupported');
    manualStop = false;
    voiceBuffer = document.getElementById('msgInput').value.trim();
    try { recognition.start(); } catch (_) {}
  }

  function stopVoiceMic() {
    manualStop = true;
    isListening = false;
    document.getElementById('fabMicSend').classList.remove('recording');
    setWaveformVisible(false);
    if (recognition) { try { recognition.stop(); } catch (_) {} }
    updateFabIcon();
  }
})();

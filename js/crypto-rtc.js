import { getSavedRoom } from './storage.js';

const DEV_ID_KEY = 'beam_dev_id_v6';
const CHUNK_SIZE = 64 * 1024;
const MAX_MSGS_PER_SEC = 25;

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

export class BeamRtc {
  constructor(callbacks) {
    this.myDevId = getMyDeviceId();
    this.cb = callbacks;
    this.peer = null;
    this.conn = null;
    this.pairedDevId = null; // Strictly 2 devices maximum (self + 1 paired device)
    this.incomingBuffers = new Map();
    this.reconnectTimer = null;
    this.rxTimestamps = [];
  }

  _allowPacketRate() {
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

    this.reconnectTimer = setInterval(() => this.syncConnection(), 2000);
  }

  wakeAndHeal() {
    if (!this.peer || this.peer.destroyed) {
      this._createPeer();
      return;
    }
    if (this.peer.disconnected) {
      try { this.peer.reconnect(); } catch (_) {}
    }
    this.syncConnection();
  }

  _createPeer() {
    if (this.peer) { try { this.peer.destroy(); } catch (_) {} }
    this.conn = null;
    this.pairedDevId = null;

    const room = getSavedRoom();
    const regId = (room && room.role === 'host')
      ? `beam-h-${room.roomId}`
      : `beam-j-${this.myDevId}`;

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
      this.syncConnection();
    });

    this.peer.on('connection', (incomingConn) => {
      const roomNow = getSavedRoom();
      const senderDevId = incomingConn.metadata?.devId;
      const reqRoomId = incomingConn.metadata?.roomId;

      if (!roomNow || reqRoomId !== roomNow.roomId || !senderDevId || senderDevId === this.myDevId) {
        incomingConn.close();
        return;
      }

      // Strictly 1-to-1: reject any 3rd device
      if (this.pairedDevId && this.pairedDevId !== senderDevId) {
        incomingConn.close();
        return;
      }
      if (this.conn && this.conn.open && this.conn !== incomingConn) {
        incomingConn.close();
        return;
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

  syncConnection() {
    if (!this.peer || this.peer.disconnected || this.peer.destroyed) return;
    const room = getSavedRoom();
    if (!room || !room.roomId) return;
    if (this.conn && this.conn.open) return;

    if (room.role === 'joiner') {
      try {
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
      if (!this._allowPacketRate()) return;
      const r = getSavedRoom();
      if (!r || r.roomId !== room.roomId) { c.close(); return; }
      const key = await deriveRoomKey(r.roomId, r.secret);

      if (pkt.type === 'ack_delivered') {
        this.cb.onMessageDelivered(pkt.msgId);
        return;
      }
      if (pkt.type === 'ack_read') {
        this.cb.onMessagesRead(pkt.msgIds);
        return;
      }
      if (pkt.type === 'typing' && this.pairedDevId) {
        this.cb.onPeerTyping(!!pkt.active);
        return;
      }

      try {
        if (pkt.type === 'room_auth') {
          const plain = await decryptPayload(key, pkt.iv, pkt.data);
          const str = new TextDecoder().decode(plain);
          const prefix = `AUTH:${r.roomId}:`;
          if (!str.startsWith(prefix)) { c.close(); return; }
          const remoteId = str.slice(prefix.length);

          if (this.pairedDevId && this.pairedDevId !== remoteId) {
            c.close();
            return;
          }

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
          this.incomingBuffers.set(pkt.id, {
            chunks: new Array(pkt.totalChunks),
            received: 0,
            total: pkt.totalChunks,
            name: pkt.name,
            size: pkt.size,
            mime: pkt.mime,
            ts: pkt.ts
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
      type: 'file_start',
      id: fileObj.id,
      name: fileObj.name,
      size: fileObj.size,
      mime: fileObj.mime,
      ts: fileObj.ts,
      totalChunks
    });

    for (let i = 0; i < totalChunks; i++) {
      if (!this.isPeerOnline()) return false;

      if (dc && dc.bufferedAmount > 1024 * 1024) {
        await new Promise((resolve) => {
          const onLow = () => {
            dc.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', onLow);
        });
      }

      const slice = buffer.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const enc = await encryptPayload(key, slice);
      this.conn.send({
        type: 'file_chunk',
        id: fileObj.id,
        index: i,
        iv: enc.iv,
        data: enc.data
      });
      if (onProgress) onProgress(Math.round(((i + 1) / totalChunks) * 100));
    }
    return true;
  }

  sendReadAck(msgIds) {
    if (!this.isPeerOnline() || !msgIds.length) return;
    this.conn.send({ type: 'ack_read', msgIds });
  }
}

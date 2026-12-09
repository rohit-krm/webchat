import { getActiveRoom } from './storage.js';

const CLIENT_KEY = 'voksa_client_id_v4';
const CHUNK_SIZE = 64 * 1024;

export function getMyClientId() {
  let id = sessionStorage.getItem(CLIENT_KEY);
  if (!id) {
    id = 'C-' + Math.random().toString(36).substring(2, 9).toUpperCase();
    sessionStorage.setItem(CLIENT_KEY, id);
  }
  return id;
}

async function deriveRoomKey(roomId, secret) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('voksa-room-' + roomId), iterations: 60000, hash: 'SHA-256' },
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

export class VoksaRoomRtc {
  constructor(callbacks) {
    this.myClientId = getMyClientId();
    this.cb = callbacks;
    this.peer = null;
    this.conn = null;
    this.lockedPartnerClientId = null; // Strictly max 2 people in room: self + 1 partner
    this.incomingBuffers = new Map();
    this.reconnectTimer = null;
  }

  start() {
    this._createPeer();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.wakeAndHeal();
    });
    window.addEventListener('focus', () => this.wakeAndHeal());
    window.addEventListener('online', () => this.wakeAndHeal());

    this.reconnectTimer = setInterval(() => this.ensureRoomLink(), 2000);
  }

  wakeAndHeal() {
    if (!this.peer || this.peer.destroyed) {
      this._createPeer();
      return;
    }
    if (this.peer.disconnected) {
      try { this.peer.reconnect(); } catch (_) {}
    }
    this.ensureRoomLink();
  }

  _createPeer() {
    if (this.peer) { try { this.peer.destroy(); } catch (_) {} }
    this.conn = null;
    this.lockedPartnerClientId = null;

    const room = getActiveRoom();
    const regId = (room && room.role === 'host')
      ? `voksa-host-${room.roomId}`
      : `voksa-peer-${this.myClientId}`;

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
      this.cb.onNetworkState('Ready');
      this.ensureRoomLink();
    });

    this.peer.on('connection', (incomingConn) => {
      const roomNow = getActiveRoom();
      const senderClientId = incomingConn.metadata?.clientId;
      const reqRoomId = incomingConn.metadata?.roomId;

      if (!roomNow || reqRoomId !== roomNow.roomId || !senderClientId || senderClientId === this.myClientId) {
        incomingConn.close();
        return;
      }

      // Strict 2-person room rule: if already paired with 1 partner, reject any other device
      if (this.lockedPartnerClientId && this.lockedPartnerClientId !== senderClientId) {
        incomingConn.close();
        return;
      }
      if (this.conn && this.conn.open && this.conn !== incomingConn) {
        incomingConn.close();
        return;
      }

      this._bindConnection(incomingConn, roomNow);
    });

    this.peer.on('call', (mediaCall) => {
      const callerClientId = mediaCall.metadata?.clientId;
      if (!this.lockedPartnerClientId || callerClientId !== this.lockedPartnerClientId) {
        mediaCall.close();
        return;
      }
      this.cb.onIncomingCall(mediaCall);
    });

    this.peer.on('disconnected', () => {
      this.cb.onNetworkState('Reconnecting...');
      try { this.peer.reconnect(); } catch (_) {}
    });

    this.peer.on('error', () => {
      this.cb.onNetworkState('Offline');
    });
  }

  ensureRoomLink() {
    if (!this.peer || this.peer.disconnected || this.peer.destroyed) return;
    const room = getActiveRoom();
    if (!room || !room.roomId) return;
    if (this.conn && this.conn.open) return;

    if (room.role === 'joiner') {
      try {
        const c = this.peer.connect(`voksa-host-${room.roomId}`, {
          reliable: true,
          metadata: { clientId: this.myClientId, roomId: room.roomId }
        });
        this._bindConnection(c, room);
      } catch (_) {}
    }
  }

  resetPeerForRoom() {
    this._createPeer();
  }

  async _bindConnection(c, room) {
    c.on('open', async () => {
      const key = await deriveRoomKey(room.roomId, room.secret);
      const token = await encryptPayload(key, new TextEncoder().encode(`ROOM:${room.roomId}:${this.myClientId}`));
      c.send({ type: 'room_auth', clientId: this.myClientId, iv: token.iv, data: token.data });
    });

    c.on('data', async (pkt) => {
      const currentRoom = getActiveRoom();
      if (!currentRoom || currentRoom.roomId !== room.roomId) {
        c.close();
        return;
      }
      const key = await deriveRoomKey(currentRoom.roomId, currentRoom.secret);

      if (pkt.type === 'ack_delivered') {
        this.cb.onMessageDelivered(pkt.msgId);
        return;
      }
      if (pkt.type === 'ack_read') {
        this.cb.onMessagesRead(pkt.msgIds);
        return;
      }
      if (pkt.type === 'call_ctrl') {
        this.cb.onCallSignal(pkt.action);
        return;
      }

      try {
        if (pkt.type === 'room_auth') {
          const plain = await decryptPayload(key, pkt.iv, pkt.data);
          const text = new TextDecoder().decode(plain);
          const expectedPrefix = `ROOM:${currentRoom.roomId}:`;
          if (!text.startsWith(expectedPrefix)) {
            c.close();
            return;
          }
          const peerClientId = text.slice(expectedPrefix.length);

          if (this.lockedPartnerClientId && this.lockedPartnerClientId !== peerClientId) {
            c.close();
            return;
          }

          this.lockedPartnerClientId = peerClientId;
          this.conn = c;
          this.cb.onPartnerStatusChanged(true);

          if (!pkt.isAck) {
            const reply = await encryptPayload(key, new TextEncoder().encode(`ROOM:${currentRoom.roomId}:${this.myClientId}`));
            c.send({ type: 'room_auth', clientId: this.myClientId, iv: reply.iv, data: reply.data, isAck: true });
          }
          return;
        }

        if (!this.lockedPartnerClientId || pkt.type === undefined) return;

        if (pkt.type === 'text') {
          const plain = await decryptPayload(key, pkt.iv, pkt.data);
          const msgText = new TextDecoder().decode(plain);
          c.send({ type: 'ack_delivered', msgId: pkt.id });
          this.cb.onIncomingText({ id: pkt.id, text: msgText, ts: pkt.ts });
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
        this.lockedPartnerClientId = null;
        this.cb.onPartnerStatusChanged(false);
      }
    });
  }

  isPartnerConnected() {
    return !!(this.conn && this.conn.open && this.lockedPartnerClientId);
  }

  async sendEncryptedText(msgObj) {
    if (!this.isPartnerConnected()) return false;
    const room = getActiveRoom();
    const key = await deriveRoomKey(room.roomId, room.secret);
    const enc = await encryptPayload(key, new TextEncoder().encode(msgObj.text));
    this.conn.send({ type: 'text', id: msgObj.id, ts: msgObj.ts, iv: enc.iv, data: enc.data });
    return true;
  }

  async sendEncryptedFile(fileObj, onProgress) {
    if (!this.isPartnerConnected()) return false;
    const room = getActiveRoom();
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
      if (!this.isPartnerConnected()) return false;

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
    if (!this.isPartnerConnected() || !msgIds.length) return;
    this.conn.send({ type: 'ack_read', msgIds });
  }

  sendCallControl(action) {
    if (!this.isPartnerConnected()) return;
    this.conn.send({ type: 'call_ctrl', action });
  }

  startMediaCall(stream, withVideo) {
    const room = getActiveRoom();
    if (!this.isPartnerConnected() || !room) return null;
    const targetId = room.role === 'host'
      ? `voksa-peer-${this.lockedPartnerClientId}`
      : `voksa-host-${room.roomId}`;
    return this.peer.call(targetId, stream, {
      metadata: { clientId: this.myClientId, video: withVideo }
    });
  }
}

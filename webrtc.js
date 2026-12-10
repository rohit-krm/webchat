/**
 * webrtc.js — PeerJS Connection, Bidirectional Auto-Dialer & 32KB Chunked Album/File Transfer
 */
const CHUNK_SIZE = 32 * 1024; // 32 KB

let peer = null;
let conn = null;
let reconnectLoop = null;
let pendingAttempt = null;
let isPartnerOnline = false;
let isSendingQueue = false;

let incomingTransfer = null;
let incomingChunks = [];
let receivedBytes = 0;
const incomingAlbums = new Map();

function bootPeerNetwork(showQRIfUnpaired) {
    if (peer && !peer.destroyed) peer.destroy();

    const partnerId = localStorage.getItem('zap_partner_id');
    setStatus(partnerId ? 'Connecting...' : 'Waiting for scan...', 'yellow');

    if (typeof Peer === 'undefined') {
        setStatus('Ready (Offline mode)', 'yellow');
        return;
    }

    peer = new Peer(myPeerId, {
        debug: 0,
        config: {
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' }
            ]
        }
    });

    peer.on('open', (id) => {
        generateQR(id);
        const currentPartner = localStorage.getItem('zap_partner_id');
        if (showQRIfUnpaired && !currentPartner) {
            openQRModal();
        }
        startBidirectionalDialer();
    });

    peer.on('connection', (incomingConn) => {
        const savedPartner = localStorage.getItem('zap_partner_id');
        if (savedPartner && incomingConn.peer !== savedPartner) {
            incomingConn.close();
            return;
        }
        if (conn && conn.open) conn.close();
        conn = incomingConn;
        setupConnectionHandlers();
    });

    peer.on('disconnected', () => {
        if (peer && !peer.destroyed) {
            setStatus('Reconnecting...', 'yellow');
            peer.reconnect();
        }
    });

    peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
            setStatus('Syncing...', 'yellow');
            setTimeout(() => bootPeerNetwork(showQRIfUnpaired), 2000);
        } else if (err.type === 'peer-unavailable') {
            if (!conn || !conn.open) {
                isPartnerOnline = false;
                setStatus('Offline • Auto-reconnecting', 'yellow');
            }
        }
    });
}

function startBidirectionalDialer() {
    if (reconnectLoop) clearInterval(reconnectLoop);

    const tryDial = () => {
        const partnerId = localStorage.getItem('zap_partner_id');
        if (!partnerId || !peer || peer.destroyed || !peer.open) return;
        if (conn && conn.open) return;

        if (pendingAttempt && !pendingAttempt.open) {
            try { pendingAttempt.close(); } catch (e) {}
        }

        const attempt = peer.connect(partnerId, { reliable: true });
        pendingAttempt = attempt;

        attempt.on('open', () => {
            if (conn && conn.open && conn !== attempt) {
                attempt.close();
                return;
            }
            conn = attempt;
            pendingAttempt = null;
            setupConnectionHandlers();
        });
    };

    tryDial();
    reconnectLoop = setInterval(tryDial, 2500);
}

function setupConnectionHandlers() {
    const activate = () => {
        isPartnerOnline = true;
        setStatus('Connected', 'green');
        closeQRModal();
        localStorage.setItem('zap_partner_id', conn.peer);
        conn.send({ type: 'handshake', deviceName: myDeviceName, peerId: myPeerId });
    };

    if (conn.open) activate();
    else conn.on('open', activate);

    conn.on('data', async (data) => {
        if (data.type === 'handshake') {
            localStorage.setItem('zap_peer_name', data.deviceName);
            if (data.peerId) localStorage.setItem('zap_partner_id', data.peerId);
            const peerEl = document.getElementById('peer-name-display');
            if (peerEl) peerEl.innerText = data.deviceName;
            return;
        }

        if (data.type === 'typing') {
            if (isPartnerOnline) {
                setStatus(data.isTyping ? 'typing...' : 'Connected', 'green');
            }
            return;
        }

        if (data.type === 'ack') {
            const msg = messageMap.get(data.id);
            if (msg) {
                msg.delivered = true;
                await saveMessageToDB(msg);
                const tickEl = document.getElementById(`tick-${data.id}`);
                if (tickEl) tickEl.className = 'fa-solid fa-check-double text-sky-500 text-[10px]';
            }
            return;
        }

        if (data.type === 'reaction') {
            applyReactionLocal(data.id, data.emoji, false);
            return;
        }

        if (data.type === 'delete') {
            removeMessageLocal(data.id, false);
            return;
        }

        if (data.type === 'text') {
            const msgObj = {
                id: data.id,
                sender: 'peer',
                type: 'text',
                text: data.text,
                replyTo: data.replyTo || null,
                timestamp: data.timestamp,
                size: data.text.length * 2
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            if (conn && conn.open) conn.send({ type: 'ack', id: msgObj.id });
            return;
        }

        if (data.type === 'file-start') {
            incomingTransfer = data;
            incomingChunks = [];
            receivedBytes = 0;
            const label = data.albumTotal > 1 ? `Photo ${data.albumIndex + 1}/${data.albumTotal}` : data.name;
            showTransferProgress(label, 0);
            return;
        }

        if (data.type === 'file-chunk') {
            incomingChunks.push(data.chunk);
            receivedBytes += data.chunk.byteLength;
            if (incomingTransfer) {
                const pct = Math.min(100, Math.round((receivedBytes / incomingTransfer.fileSize) * 100));
                const label = incomingTransfer.albumTotal > 1
                    ? `Photo ${incomingTransfer.albumIndex + 1}/${incomingTransfer.albumTotal}`
                    : incomingTransfer.name;
                showTransferProgress(label, pct);
            }
            return;
        }

        if (data.type === 'file-end') {
            if (!incomingTransfer) return;
            const meta = incomingTransfer;
            const blob = new Blob(incomingChunks, { type: meta.mimeType });
            incomingTransfer = null;
            incomingChunks = [];

            if (meta.albumId && meta.albumTotal > 1) {
                if (!incomingAlbums.has(meta.albumId)) {
                    incomingAlbums.set(meta.albumId, {
                        id: meta.albumId,
                        sender: 'peer',
                        type: 'album',
                        caption: meta.caption || '',
                        replyTo: meta.replyTo || null,
                        timestamp: meta.timestamp,
                        items: [],
                        size: 0
                    });
                }
                const album = incomingAlbums.get(meta.albumId);
                album.items.push({
                    fileName: meta.name,
                    fileSize: meta.fileSize,
                    mimeType: meta.mimeType,
                    blob: blob
                });
                album.size += meta.fileSize;

                if (album.items.length >= meta.albumTotal) {
                    hideTransferProgress();
                    incomingAlbums.delete(meta.albumId);
                    messageMap.set(album.id, album);
                    renderMessage(album, true);
                    await saveMessageToDB(album);
                    if (conn && conn.open) conn.send({ type: 'ack', id: album.id });
                }
                return;
            }

            hideTransferProgress();
            const msgObj = {
                id: meta.id,
                sender: 'peer',
                type: 'file',
                fileName: meta.name,
                fileSize: meta.fileSize,
                mimeType: meta.mimeType,
                caption: meta.caption || '',
                replyTo: meta.replyTo || null,
                blob: blob,
                timestamp: meta.timestamp,
                size: meta.fileSize
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            if (conn && conn.open) conn.send({ type: 'ack', id: msgObj.id });
        }
    });

    conn.on('close', () => {
        conn = null;
        isPartnerOnline = false;
        setStatus('Offline • Auto-reconnecting', 'yellow');
    });
}

async function handleFileSelect(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;

    if (!conn || !conn.open) {
        showToast("Partner offline");
        return;
    }

    if (isSendingQueue) {
        showToast("Wait for current transfer");
        return;
    }

    const validFiles = files.filter(f => {
        if (f.size > MAX_FILE_SIZE) {
            showToast(`${f.name} exceeds 1 GB`);
            return false;
        }
        return true;
    });
    if (!validFiles.length) return;

    const input = document.getElementById('msg-input');
    const captionText = input.value.trim();
    if (captionText) {
        input.value = '';
        input.style.height = 'auto';
    }
    const replySnapshot = activeReply;
    cancelReply();

    isSendingQueue = true;
    try {
        const imageFiles = validFiles.filter(f => f.type && f.type.startsWith('image/'));
        const otherFiles = validFiles.filter(f => !f.type || !f.type.startsWith('image/'));

        if (imageFiles.length >= 2) {
            const albumId = 'alb-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5);
            const timestamp = Date.now();
            const totalSize = imageFiles.reduce((acc, f) => acc + f.size, 0);

            const albumObj = {
                id: albumId,
                sender: 'me',
                type: 'album',
                caption: captionText,
                replyTo: replySnapshot,
                delivered: false,
                timestamp: timestamp,
                size: totalSize,
                items: imageFiles.map(f => ({
                    fileName: f.name,
                    fileSize: f.size,
                    mimeType: f.type,
                    blob: f
                }))
            };

            messageMap.set(albumObj.id, albumObj);
            renderMessage(albumObj, true);
            await saveMessageToDB(albumObj);

            for (let i = 0; i < imageFiles.length; i++) {
                await streamFileOverWebRTC(imageFiles[i], {
                    id: `${albumId}-${i}`,
                    albumId: albumId,
                    albumIndex: i,
                    albumTotal: imageFiles.length,
                    caption: i === 0 ? captionText : '',
                    replyTo: i === 0 ? replySnapshot : null,
                    timestamp: timestamp
                });
            }
        } else if (imageFiles.length === 1) {
            await sendSingleFile(imageFiles[0], captionText, replySnapshot);
        }

        for (let i = 0; i < otherFiles.length; i++) {
            const cap = (imageFiles.length === 0 && i === 0) ? captionText : '';
            const rep = (imageFiles.length === 0 && i === 0) ? replySnapshot : null;
            await sendSingleFile(otherFiles[i], cap, rep);
        }
    } catch (err) {
        showToast("Transfer interrupted");
    } finally {
        isSendingQueue = false;
        hideTransferProgress();
    }
}

async function sendSingleFile(file, caption, replyTo) {
    const msgId = Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    const timestamp = Date.now();

    const msgObj = {
        id: msgId,
        sender: 'me',
        type: 'file',
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
        caption: caption,
        replyTo: replyTo,
        delivered: false,
        blob: file,
        timestamp: timestamp,
        size: file.size
    };

    messageMap.set(msgObj.id, msgObj);
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);

    await streamFileOverWebRTC(file, {
        id: msgId,
        caption: caption,
        replyTo: replyTo,
        timestamp: timestamp
    });
}

async function streamFileOverWebRTC(file, meta) {
    if (!conn || !conn.open) throw new Error("Disconnected");

    conn.send({
        type: 'file-start',
        id: meta.id,
        albumId: meta.albumId || null,
        albumIndex: meta.albumIndex || 0,
        albumTotal: meta.albumTotal || 1,
        name: file.name,
        fileSize: file.size,
        mimeType: file.type,
        caption: meta.caption || '',
        replyTo: meta.replyTo || null,
        timestamp: meta.timestamp
    });

    const label = meta.albumTotal > 1 ? `Photo ${meta.albumIndex + 1}/${meta.albumTotal}` : file.name;
    showTransferProgress(label, 0);

    let offset = 0;
    const dc = conn.dataChannel;

    while (offset < file.size) {
        if (!conn || !conn.open) throw new Error("Connection lost");

        if (dc && dc.bufferedAmount > 256 * 1024) {
            await new Promise(r => setTimeout(r, 30));
            continue;
        }

        const slice = file.slice(offset, offset + CHUNK_SIZE);
        const buffer = await slice.arrayBuffer();
        conn.send({ type: 'file-chunk', chunk: buffer });
        offset += buffer.byteLength;

        const pct = Math.min(100, Math.round((offset / file.size) * 100));
        showTransferProgress(label, pct);
    }

    while (dc && dc.bufferedAmount > 0 && conn && conn.open) {
        await new Promise(r => setTimeout(r, 20));
    }

    conn.send({ type: 'file-end', id: meta.id });
    await new Promise(r => setTimeout(r, 40));
}

/**
 * webrtc.js — PeerJS Connection, Zombie-Link Watchdog, Auto-Recovery & 32KB Chunked Transfer
 */
const CHUNK_SIZE = 32 * 1024; // 32 KB

let peer = null;
let conn = null;
let reconnectLoop = null;
let watchdogLoop = null;
let rebootTimer = null;
let pendingAttempt = null;
let isPartnerOnline = false;
let isSendingQueue = false;
let lastPongReceived = 0;

let incomingTransfer = null;
let incomingChunks = [];
let receivedBytes = 0;
const incomingAlbums = new Map();

function schedulePeerReboot(delayMs = 2000, showQRIfUnpaired = false) {
    if (rebootTimer) clearTimeout(rebootTimer);
    rebootTimer = setTimeout(() => {
        rebootTimer = null;
        if (localStorage.getItem('zap_paired') === 'true') {
            bootPeerNetwork(showQRIfUnpaired);
        }
    }, delayMs);
}

function bootPeerNetwork(showQRIfUnpaired) {
    if (rebootTimer) {
        clearTimeout(rebootTimer);
        rebootTimer = null;
    }

    if (peer) {
        try { peer.removeAllListeners(); } catch (e) {}
        try { if (!peer.destroyed) peer.destroy(); } catch (e) {}
        peer = null;
    }

    const partnerId = localStorage.getItem('zap_partner_id');
    setStatus(partnerId ? 'Connecting...' : 'Waiting for scan...', 'yellow');

    if (typeof Peer === 'undefined') {
        setStatus('Offline mode', 'yellow');
        return;
    }

    try {
        peer = new Peer(myPeerId, {
            debug: 0,
            config: {
                iceServers: [
                    { urls: 'stun:stun.l.google.com:19302' },
                    { urls: 'stun:stun1.l.google.com:19302' },
                    { urls: 'stun:stun2.l.google.com:19302' }
                ]
            }
        });
    } catch (e) {
        schedulePeerReboot(2500, showQRIfUnpaired);
        return;
    }

    peer.on('open', (id) => {
        generateQR(id);
        const currentPartner = localStorage.getItem('zap_partner_id');
        if (showQRIfUnpaired && !currentPartner) {
            openQRModal();
        }
        startBidirectionalDialer();
        startConnectionWatchdog();
    });

    peer.on('connection', (incomingConn) => {
        const savedPartner = localStorage.getItem('zap_partner_id');
        if (savedPartner && incomingConn.peer !== savedPartner) {
            incomingConn.close();
            return;
        }
        if (conn && conn !== incomingConn) {
            try { conn.close(); } catch (e) {}
        }
        conn = incomingConn;
        setupConnectionHandlers();
    });

    peer.on('disconnected', () => {
        if (peer && !peer.destroyed) {
            setStatus('Reconnecting...', 'yellow');
            try {
                peer.reconnect();
            } catch (e) {
                schedulePeerReboot(2000, showQRIfUnpaired);
            }
        }
    });

    peer.on('close', () => {
        isPartnerOnline = false;
        schedulePeerReboot(2000, showQRIfUnpaired);
    });

    peer.on('error', (err) => {
        if (err.type === 'peer-unavailable') {
            if (!conn || !conn.open) {
                isPartnerOnline = false;
                setStatus('Offline • Auto-reconnecting', 'yellow');
            }
            return;
        }
        // Handle unavailable-id, network, socket-error, server-error, webrtc errors automatically
        isPartnerOnline = false;
        setStatus('Reconnecting...', 'yellow');
        schedulePeerReboot(2000, showQRIfUnpaired);
    });
}

function startBidirectionalDialer() {
    if (reconnectLoop) clearInterval(reconnectLoop);

    const tryDial = () => {
        const partnerId = localStorage.getItem('zap_partner_id');
        if (!partnerId || !peer || peer.destroyed || !peer.open) return;
        if (conn && conn.open && isIceHealthy(conn)) return;

        if (pendingAttempt && !pendingAttempt.open) {
            try { pendingAttempt.close(); } catch (e) {}
        }

        try {
            const attempt = peer.connect(partnerId, { reliable: true });
            pendingAttempt = attempt;

            attempt.on('open', () => {
                if (conn && conn.open && isIceHealthy(conn) && conn !== attempt) {
                    attempt.close();
                    return;
                }
                conn = attempt;
                pendingAttempt = null;
                setupConnectionHandlers();
            });
        } catch (e) {}
    };

    tryDial();
    reconnectLoop = setInterval(tryDial, 2200);
}

function isIceHealthy(connection) {
    if (!connection || !connection.open) return false;
    const pc = connection.peerConnection;
    if (!pc) return true;
    const state = pc.iceConnectionState;
    return state !== 'disconnected' && state !== 'failed' && state !== 'closed';
}

/**
 * WATCHDOG: Detects silent mobile-data drops & zombie sockets every 3s
 */
function startConnectionWatchdog() {
    if (watchdogLoop) clearInterval(watchdogLoop);

    watchdogLoop = setInterval(() => {
        if (localStorage.getItem('zap_paired') !== 'true') return;

        // 1. Ensure PeerJS signaling socket is alive
        if (!peer || peer.destroyed || !peer.open) {
            if (!rebootTimer) bootPeerNetwork(false);
            return;
        }
        if (peer.disconnected) {
            try { peer.reconnect(); } catch (e) { schedulePeerReboot(1500, false); }
            return;
        }

        // 2. Check active P2P connection health & heartbeat
        if (conn) {
            const iceDead = !isIceHealthy(conn);
            const pingTimedOut = isPartnerOnline && lastPongReceived > 0 && (Date.now() - lastPongReceived > 9000);

            if (iceDead || pingTimedOut) {
                try { conn.close(); } catch (e) {}
                conn = null;
                isPartnerOnline = false;
                setStatus('Offline • Auto-reconnecting', 'yellow');
                return;
            }

            if (conn.open) {
                try { conn.send({ type: 'ping' }); } catch (e) {}
            }
        }
    }, 3000);
}

function setupConnectionHandlers() {
    const activate = async () => {
        isPartnerOnline = true;
        lastPongReceived = Date.now();
        setStatus('Connected', 'green');
        closeQRModal();
        localStorage.setItem('zap_partner_id', conn.peer);
        conn.send({ type: 'handshake', deviceName: myDeviceName, peerId: myPeerId });
        await flushPendingQueue();
    };

    if (conn.open) activate();
    else conn.on('open', activate);

    if (conn.peerConnection) {
        conn.peerConnection.oniceconnectionstatechange = () => {
            if (!conn) return;
            const st = conn.peerConnection?.iceConnectionState;
            if (st === 'disconnected' || st === 'failed' || st === 'closed') {
                try { conn.close(); } catch (e) {}
                conn = null;
                isPartnerOnline = false;
                setStatus('Offline • Auto-reconnecting', 'yellow');
            }
        };
    }

    conn.on('data', async (data) => {
        lastPongReceived = Date.now();

        if (data.type === 'ping') {
            if (conn && conn.open) {
                try { conn.send({ type: 'pong' }); } catch (e) {}
            }
            return;
        }

        if (data.type === 'pong') return;

        if (data.type === 'handshake') {
            localStorage.setItem('zap_peer_name', data.deviceName);
            if (data.peerId) localStorage.setItem('zap_partner_id', data.peerId);
            const peerEl = document.getElementById('peer-name-display');
            if (peerEl) peerEl.innerText = data.deviceName;
            await flushPendingQueue();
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
            if (messageMap.has(data.id)) {
                if (conn && conn.open) conn.send({ type: 'ack', id: data.id });
                return;
            }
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
                    if (!messageMap.has(album.id)) {
                        messageMap.set(album.id, album);
                        renderMessage(album, true);
                        await saveMessageToDB(album);
                    }
                    if (conn && conn.open) conn.send({ type: 'ack', id: album.id });
                }
                return;
            }

            hideTransferProgress();
            if (messageMap.has(meta.id)) {
                if (conn && conn.open) conn.send({ type: 'ack', id: meta.id });
                return;
            }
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

function handleFileSelect(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    addFilesToAttachmentTray(files);
}

async function sendFileBatch(files, captionText, replySnapshot) {
    if (!files.length) return;
    const isOnline = !!(conn && conn.open && isIceHealthy(conn));

    if (isOnline && isSendingQueue) {
        showToast("Wait for current transfer");
        return;
    }

    const validFiles = files.filter(f => {
        if (!isOnline && f.size > MAX_CACHE_MEDIA_SIZE) {
            showToast(`${f.name}: Offline queue max 5 MB`);
            return false;
        }
        return true;
    });
    if (!validFiles.length) return;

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
                fileName: f.name || `photo_${Date.now()}.png`,
                fileSize: f.size,
                mimeType: f.type,
                blob: f
            }))
        };

        messageMap.set(albumObj.id, albumObj);
        renderMessage(albumObj, true);
        await saveMessageToDB(albumObj);

        if (isOnline) {
            isSendingQueue = true;
            try {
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
            } catch (err) {
                showToast("Queued — will send when online");
            } finally {
                isSendingQueue = false;
                hideTransferProgress();
            }
        } else {
            showToast("Queued — will send when partner comes online");
        }
    } else if (imageFiles.length === 1) {
        await sendSingleFile(imageFiles[0], captionText, replySnapshot);
    }

    for (let i = 0; i < otherFiles.length; i++) {
        const cap = (imageFiles.length === 0 && i === 0) ? captionText : '';
        const rep = (imageFiles.length === 0 && i === 0) ? replySnapshot : null;
        await sendSingleFile(otherFiles[i], cap, rep);
    }
}

async function sendSingleFile(file, caption, replyTo) {
    const isOnline = !!(conn && conn.open && isIceHealthy(conn));
    if (!isOnline && file.size > MAX_CACHE_MEDIA_SIZE) {
        showToast("Offline queue supports files up to 5 MB");
        return;
    }

    const msgId = Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    const timestamp = Date.now();
    const safeName = file.name || `file_${timestamp}`;

    const msgObj = {
        id: msgId,
        sender: 'me',
        type: 'file',
        fileName: safeName,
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

    if (!isOnline) {
        showToast("Queued — will send when partner comes online");
        return;
    }

    isSendingQueue = true;
    try {
        await streamFileOverWebRTC(file, {
            id: msgId,
            name: safeName,
            caption: caption,
            replyTo: replyTo,
            timestamp: timestamp
        });
    } catch (err) {
        showToast("Queued — will send when online");
    } finally {
        isSendingQueue = false;
        hideTransferProgress();
    }
}

async function streamFileOverWebRTC(file, meta) {
    if (!conn || !conn.open) throw new Error("Disconnected");

    const fileName = meta.name || file.name || `file_${Date.now()}`;
    conn.send({
        type: 'file-start',
        id: meta.id,
        albumId: meta.albumId || null,
        albumIndex: meta.albumIndex || 0,
        albumTotal: meta.albumTotal || 1,
        name: fileName,
        fileSize: file.size,
        mimeType: file.type,
        caption: meta.caption || '',
        replyTo: meta.replyTo || null,
        timestamp: meta.timestamp
    });

    const label = meta.albumTotal > 1 ? `Photo ${meta.albumIndex + 1}/${meta.albumTotal}` : fileName;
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

/**
 * AUTO-FLUSH OFFLINE QUEUE ON RECONNECT
 */
let isFlushingQueue = false;

async function flushPendingQueue() {
    if (isFlushingQueue || !conn || !conn.open) return;
    isFlushingQueue = true;

    try {
        const dbPending = await getPendingOutgoingMessages();
        const combinedMap = new Map();
        dbPending.forEach(m => combinedMap.set(m.id, m));
        messageMap.forEach(m => {
            if (m.sender === 'me' && !m.delivered) combinedMap.set(m.id, m);
        });

        const queue = Array.from(combinedMap.values()).sort((a, b) => a.timestamp - b.timestamp);
        if (queue.length === 0) return;

        showToast(`Delivering ${queue.length} queued message${queue.length > 1 ? 's' : ''}...`);

        for (const msg of queue) {
            if (!conn || !conn.open) break;

            if (msg.type === 'text') {
                conn.send({
                    type: 'text',
                    id: msg.id,
                    text: msg.text,
                    replyTo: msg.replyTo || null,
                    timestamp: msg.timestamp
                });
                await new Promise(r => setTimeout(r, 50));
            } else if (msg.type === 'file' && msg.blob) {
                await streamFileOverWebRTC(msg.blob, {
                    id: msg.id,
                    name: msg.fileName,
                    caption: msg.caption || '',
                    replyTo: msg.replyTo || null,
                    timestamp: msg.timestamp
                });
            } else if (msg.type === 'album' && Array.isArray(msg.items)) {
                for (let i = 0; i < msg.items.length; i++) {
                    const item = msg.items[i];
                    if (!item.blob) continue;
                    await streamFileOverWebRTC(item.blob, {
                        id: `${msg.id}-${i}`,
                        albumId: msg.id,
                        albumIndex: i,
                        albumTotal: msg.items.length,
                        name: item.fileName,
                        caption: i === 0 ? (msg.caption || '') : '',
                        replyTo: i === 0 ? (msg.replyTo || null) : null,
                        timestamp: msg.timestamp
                    });
                }
            }
        }
    } catch (err) {
    } finally {
        isFlushingQueue = false;
        hideTransferProgress();
    }
}

/**
 * AUTO-RECOVERY ON NETWORK CHANGE & INSTANT HEADER REFRESH
 */
window.addEventListener('online', () => {
    if (localStorage.getItem('zap_paired') === 'true') {
        setStatus('Network back • Reconnecting...', 'yellow');
        // Wait 900ms for mobile data DNS/TLS routing to stabilize before opening WebSocket
        schedulePeerReboot(900, false);
    }
});

window.addEventListener('offline', () => {
    isPartnerOnline = false;
    setStatus('No internet • Offline', 'yellow');
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && localStorage.getItem('zap_paired') === 'true') {
        if (!peer || peer.destroyed || peer.disconnected || !conn || !conn.open || !isIceHealthy(conn)) {
            schedulePeerReboot(400, false);
        } else {
            flushPendingQueue();
        }
    }
});

function manualRefreshConnection(forceReload = false) {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const icon = document.getElementById('header-refresh-icon');
    if (icon) {
        icon.classList.add('fa-spin');
        setTimeout(() => icon.classList.remove('fa-spin'), 1500);
    }

    if (forceReload) {
        location.reload();
        return;
    }

    showToast("Reconnecting...");
    if (reconnectLoop) clearInterval(reconnectLoop);
    if (pendingAttempt) {
        try { pendingAttempt.close(); } catch (e) {}
        pendingAttempt = null;
    }
    if (conn) {
        try { conn.close(); } catch (e) {}
        conn = null;
    }
    isPartnerOnline = false;
    bootPeerNetwork(false);

    // Safety net: if PeerJS signaling socket still didn't open within 2.5s, perform a clean reload
    // (preserves all IndexedDB chats & pairing, gives fresh OS network stack)
    setTimeout(() => {
        if (localStorage.getItem('zap_paired') === 'true' && (!peer || !peer.open)) {
            location.reload();
        }
    }, 2500);
}

/**
 * webrtc.js — Sub-Second Pairing, Instant LAN/Internet Reconnect & 32KB Chunked Transfer
 */
const CHUNK_SIZE = 32 * 1024; // 32 KB

let peer = null;
let conn = null;
let reconnectLoop = null;
let watchdogLoop = null;
let rebootTimer = null;
let fastDialTimers = [];
let pendingAttempt = null;
let isPartnerOnline = false;
let isSendingQueue = false;
let lastPongReceived = 0;
let dialStartedAt = 0;
let connectTimedOut = false;
const CONNECT_TIMEOUT_MS = 90 * 1000; // Stop auto-trying after 90 seconds

let incomingTransfer = null;
let incomingChunks = [];
let receivedBytes = 0;
const incomingAlbums = new Map();

function clearFastDialTimers() {
    fastDialTimers.forEach(t => clearTimeout(t));
    fastDialTimers = [];
}

function schedulePeerReboot(delayMs = 800, showQRIfUnpaired = false, useEphemeralAlias = false) {
    if (rebootTimer) clearTimeout(rebootTimer);
    rebootTimer = setTimeout(() => {
        rebootTimer = null;
        if (localStorage.getItem('zap_paired') === 'true') {
            bootPeerNetwork(showQRIfUnpaired, useEphemeralAlias);
        }
    }, delayMs);
}

function bootPeerNetwork(showQRIfUnpaired, useEphemeralAlias = false) {
    if (rebootTimer) {
        clearTimeout(rebootTimer);
        rebootTimer = null;
    }
    clearFastDialTimers();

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

    // Use permanent myPeerId by default so 2-day-later reconnects find each other immediately.
    // If signaling server still holds old socket during rapid refresh ('unavailable-id'),
    // switch immediately to an ephemeral alias so we connect in <1s instead of waiting 2 minutes!
    const activeSignalingId = useEphemeralAlias
        ? `${myPeerId}-r${Math.random().toString(36).substring(2, 6)}`
        : myPeerId;

    const iceConfig = navigator.onLine
        ? { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], iceCandidatePoolSize: 4, iceTransportPolicy: 'all' }
        : { iceServers: [], iceCandidatePoolSize: 2 };

    try {
        peer = new Peer(activeSignalingId, {
            debug: 0,
            config: iceConfig
        });
    } catch (e) {
        schedulePeerReboot(1000, showQRIfUnpaired, false);
        return;
    }

    peer.on('open', () => {
        // Always render permanent myPeerId in QR so saved pairing stays consistent
        generateQR(myPeerId);
        const currentPartner = localStorage.getItem('zap_partner_id');
        if (showQRIfUnpaired && !currentPartner) {
            openQRModal();
        }
        startBidirectionalDialer();
        startConnectionWatchdog();
    });

    peer.on('connection', (incomingConn) => {
        const savedPartner = localStorage.getItem('zap_partner_id');
        // Accept if unpaired (first QR scan) OR if incoming peer matches saved partner (including alias)
        const incomingBaseId = (incomingConn.peer || '').replace(/-r[a-z0-9]+$/, '');
        const qrDialogOpen = document.getElementById('qr-dialog')?.style.display === 'flex';
        // If user explicitly opened QR modal to pair a new phone, accept the new phone immediately and update pairing!
        if (savedPartner && incomingBaseId !== savedPartner && !qrDialogOpen) {
            incomingConn.close();
            return;
        }
        if (qrDialogOpen && incomingBaseId !== savedPartner) {
            localStorage.setItem('zap_partner_id', incomingBaseId);
            if (typeof loadMessagesFromDB === 'function') loadMessagesFromDB(incomingBaseId);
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
                schedulePeerReboot(800, showQRIfUnpaired, false);
            }
        }
    });

    peer.on('close', () => {
        isPartnerOnline = false;
        schedulePeerReboot(800, showQRIfUnpaired, false);
    });

    peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
            // Instant bypass: don't wait 2 minutes for signaling server timeout!
            bootPeerNetwork(showQRIfUnpaired, true);
            return;
        }
        if (err.type === 'peer-unavailable') {
            if (!connectTimedOut && (!conn || !conn.open)) {
                isPartnerOnline = false;
                setStatus('Waiting for partner...', 'yellow', false);
            }
            return;
        }
        isPartnerOnline = false;
        setStatus('Reconnecting...', 'yellow');
        schedulePeerReboot(1000, showQRIfUnpaired, false);
    });
}

function stopDialingForTimeout() {
    if (reconnectLoop) {
        clearInterval(reconnectLoop);
        reconnectLoop = null;
    }
    clearFastDialTimers();
    if (pendingAttempt && !pendingAttempt.open) {
        try { pendingAttempt.close(); } catch (e) {}
        pendingAttempt = null;
    }
    connectTimedOut = true;
    isPartnerOnline = false;
    setStatus('Offline', 'red', true);
}

function triggerFastReconnect() {
    connectTimedOut = false;
    dialStartedAt = Date.now();
    setStatus('Connecting...', 'yellow', false);
    if (!peer || peer.destroyed || !peer.open) {
        bootPeerNetwork(false, false);
        return;
    }
    if (peer.disconnected) {
        try { peer.reconnect(); } catch (e) { bootPeerNetwork(false, false); return; }
    }
    startBidirectionalDialer();
}

function startBidirectionalDialer() {
    if (reconnectLoop) clearInterval(reconnectLoop);
    clearFastDialTimers();
    dialStartedAt = Date.now();
    connectTimedOut = false;

    const tryDial = () => {
        const partnerId = localStorage.getItem('zap_partner_id');
        if (!partnerId || !peer || peer.destroyed || !peer.open) return;
        if (conn && conn.open && isIceHealthy(conn)) {
            if (reconnectLoop) { clearInterval(reconnectLoop); reconnectLoop = null; }
            clearFastDialTimers();
            return;
        }

        // Stop trying after 90 seconds so it doesn't keep jumping forever
        if (Date.now() - dialStartedAt > CONNECT_TIMEOUT_MS) {
            stopDialingForTimeout();
            return;
        }

        // Avoid killing a brand-new attempt that is still in the middle of ICE handshake (< 1.5s old)
        if (pendingAttempt && !pendingAttempt.open && (Date.now() - (pendingAttempt._startedAt || 0) < 1400)) {
            return;
        }
        if (pendingAttempt && !pendingAttempt.open) {
            try { pendingAttempt.close(); } catch (e) {}
            pendingAttempt = null;
        }

        try {
            const attempt = peer.connect(partnerId, { reliable: true });
            attempt._startedAt = Date.now();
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

            attempt.on('error', () => {
                if (pendingAttempt === attempt) pendingAttempt = null;
            });
        } catch (e) {}
    };

    // Rapid burst dialing for sub-second connection right after QR scan or page refresh
    tryDial();
    fastDialTimers.push(setTimeout(tryDial, 250));
    fastDialTimers.push(setTimeout(tryDial, 650));
    fastDialTimers.push(setTimeout(tryDial, 1200));
    reconnectLoop = setInterval(tryDial, 1500);
}

function isIceHealthy(connection) {
    if (!connection || !connection.open) return false;
    const pc = connection.peerConnection;
    if (!pc) return true;
    const state = pc.iceConnectionState;
    return state !== 'disconnected' && state !== 'failed' && state !== 'closed';
}

/**
 * WATCHDOG: Detects silent network drops & zombie sockets every 2.5s
 */
function startConnectionWatchdog() {
    if (watchdogLoop) clearInterval(watchdogLoop);

    watchdogLoop = setInterval(() => {
        if (localStorage.getItem('zap_paired') !== 'true') return;
        if (connectTimedOut) return;

        if (!peer || peer.destroyed || !peer.open) {
            if (!rebootTimer) bootPeerNetwork(false, false);
            return;
        }
        if (peer.disconnected) {
            try { peer.reconnect(); } catch (e) { schedulePeerReboot(800, false, false); }
            return;
        }

        if (conn) {
            const iceDead = !isIceHealthy(conn);
            const pingTimedOut = isPartnerOnline && lastPongReceived > 0 && (Date.now() - lastPongReceived > 8000);

            if (iceDead || pingTimedOut) {
                try { conn.close(); } catch (e) {}
                conn = null;
                isPartnerOnline = false;
                setStatus('Waiting for partner...', 'yellow');
                return;
            }

            if (conn.open) {
                try { conn.send({ type: 'ping' }); } catch (e) {}
            }
        }
    }, 2500);
}

function setupConnectionHandlers() {
    const activate = async () => {
        isPartnerOnline = true;
        connectTimedOut = false;
        lastPongReceived = Date.now();
        if (reconnectLoop) { clearInterval(reconnectLoop); reconnectLoop = null; }
        clearFastDialTimers();
        setStatus('Connected', 'green', false);
        closeQRModal();

        // Store permanent base partner ID (strip ephemeral suffix if any)
        const cleanPartnerId = (conn.peer || '').replace(/-r[a-z0-9]+$/, '');
        const prevPartnerId = localStorage.getItem('zap_partner_id') || '';
        if (cleanPartnerId) {
            localStorage.setItem('zap_partner_id', cleanPartnerId);
            if (cleanPartnerId !== prevPartnerId && typeof loadMessagesFromDB === 'function') {
                await loadMessagesFromDB(cleanPartnerId);
            }
        }
        localStorage.setItem('zap_paired', 'true');

        conn.send({ type: 'handshake', deviceName: myDeviceName, peerId: myPeerId, avatar: (typeof myAvatarData !== 'undefined' ? myAvatarData : '') });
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
                setStatus('Waiting for partner...', 'yellow');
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

        if (data.type === 'handshake' || data.type === 'profile-update') {
            const cleanId = (data.peerId || conn.peer || '').replace(/-r[a-z0-9]+$/, '');
            if (data.deviceName) {
                localStorage.setItem('zap_peer_name', data.deviceName);
                const peerEl = document.getElementById('peer-name-display');
                if (peerEl) peerEl.innerText = data.deviceName;
            }
            if (typeof data.avatar === 'string') {
                if (data.avatar) localStorage.setItem('zap_peer_dp', data.avatar);
                else localStorage.removeItem('zap_peer_dp');
                if (typeof updatePeerAvatarUI === 'function') updatePeerAvatarUI(data.avatar);
            }
            if (cleanId && typeof recordConnectionHistory === 'function') {
                recordConnectionHistory(cleanId, data.deviceName || 'Device', data.avatar || '');
            }
            if (data.type === 'handshake') {
                if (cleanId) localStorage.setItem('zap_partner_id', cleanId);
                localStorage.setItem('zap_paired', 'true');
                closeQRModal();
                await flushPendingQueue();
            }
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

        if (data.type === 'call-invite' || data.type === 'rtc-call-offer') {
            handleIncomingDataChannelCallOffer(data);
            return;
        }

        if (data.type === 'rtc-call-answer') {
            handleIncomingDataChannelCallAnswer(data);
            return;
        }

        if (data.type === 'rtc-call-ice') {
            handleIncomingDataChannelCallIce(data);
            return;
        }

        if (data.type === 'call-reject') {
            showToast("Call declined");
            endActiveCall(false);
            return;
        }

        if (data.type === 'call-end') {
            showToast("Call ended");
            endActiveCall(false);
            return;
        }

        if (data.type === 'text') {
            if (messageMap.has(data.id)) {
                if (conn && conn.open) conn.send({ type: 'ack', id: data.id });
                return;
            }
            const msgObj = {
                id: data.id,
                chatId: getActivePartnerId(),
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
                        chatId: getActivePartnerId(),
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
                chatId: getActivePartnerId(),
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
        setStatus('Waiting for partner...', 'yellow');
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
            chatId: getActivePartnerId(),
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
        chatId: getActivePartnerId(),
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

/**
 * LOCAL P2P AUDIO & VIDEO CALLING (Signaled directly over active DataChannel — works 100% offline on LAN/Hotspot!)
 */
let callPeerConnection = null;
let pendingOfferPayload = null;
let pendingRemoteIceQueue = [];
let localMediaStream = null;
let currentCallType = 'audio';
let isMicMuted = false;
let isCamOff = false;
let useFrontCamera = true;
let callTimerInterval = null;
let callSeconds = 0;
let ringtoneInterval = null;
let ringAudioCtx = null;

function startRingtone(isIncoming) {
    stopRingtone();
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        ringAudioCtx = new AudioCtx();
        const playBeep = () => {
            if (!ringAudioCtx) return;
            const osc = ringAudioCtx.createOscillator();
            const gain = ringAudioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.value = isIncoming ? 520 : 440;
            gain.gain.setValueAtTime(0.08, ringAudioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ringAudioCtx.currentTime + 0.65);
            osc.connect(gain);
            gain.connect(ringAudioCtx.destination);
            osc.start();
            osc.stop(ringAudioCtx.currentTime + 0.65);
        };
        playBeep();
        ringtoneInterval = setInterval(playBeep, isIncoming ? 1400 : 2200);
    } catch (e) {}
}

function stopRingtone() {
    if (ringtoneInterval) {
        clearInterval(ringtoneInterval);
        ringtoneInterval = null;
    }
    if (ringAudioCtx) {
        try { ringAudioCtx.close(); } catch (e) {}
        ringAudioCtx = null;
    }
}

function startCallTimer() {
    stopCallTimer();
    callSeconds = 0;
    const timerEl = document.getElementById('call-timer-label');
    const statusEl = document.getElementById('call-status-label');
    if (statusEl) statusEl.innerText = 'Connected';
    if (timerEl) {
        timerEl.innerText = '00:00';
        timerEl.classList.remove('hidden');
    }
    callTimerInterval = setInterval(() => {
        callSeconds++;
        const mins = String(Math.floor(callSeconds / 60)).padStart(2, '0');
        const secs = String(callSeconds % 60).padStart(2, '0');
        if (timerEl) timerEl.innerText = `${mins}:${secs}`;
    }, 1000);
}

function stopCallTimer() {
    if (callTimerInterval) {
        clearInterval(callTimerInterval);
        callTimerInterval = null;
    }
    document.getElementById('call-timer-label')?.classList.add('hidden');
}

function openCallOverlay(mode, callType, statusText) {
    currentCallType = callType;
    const modal = document.getElementById('call-modal');
    const peerName = document.getElementById('peer-name-display')?.innerText || 'Partner';
    document.getElementById('call-peer-name').innerText = peerName;
    document.getElementById('call-status-label').innerText = statusText;

    const incomingControls = document.getElementById('incoming-call-controls');
    const activeControls = document.getElementById('active-call-controls');
    const acceptIcon = document.getElementById('incoming-accept-icon');
    const btnCam = document.getElementById('btn-toggle-cam');
    const btnSwitch = document.getElementById('btn-switch-cam');
    const avatarWrap = document.getElementById('call-avatar-wrap');

    if (mode === 'incoming') {
        incomingControls.classList.remove('hidden');
        activeControls.classList.add('hidden');
        acceptIcon.className = callType === 'video' ? 'fa-solid fa-video' : 'fa-solid fa-phone';
    } else {
        incomingControls.classList.add('hidden');
        activeControls.classList.remove('hidden');
    }

    const isVideo = callType === 'video';
    btnCam.style.display = isVideo ? 'flex' : 'none';
    btnSwitch.style.display = isVideo ? 'flex' : 'none';
    avatarWrap.style.display = isVideo ? 'none' : 'block';

    modal.classList.remove('hidden');
}

async function getCallUserMedia(callType) {
    const constraints = callType === 'video'
        ? { audio: { echoCancellation: true, noiseSuppression: true }, video: { facingMode: useFrontCamera ? 'user' : 'environment' } }
        : { audio: { echoCancellation: true, noiseSuppression: true }, video: false };
    return await navigator.mediaDevices.getUserMedia(constraints);
}

function attachLocalStream(stream, isVideo) {
    localMediaStream = stream;
    const localVid = document.getElementById('local-video');
    if (localVid) {
        localVid.srcObject = stream;
        if (isVideo) localVid.classList.remove('hidden');
        else localVid.classList.add('hidden');
    }
}

function attachRemoteStream(stream) {
    stopRingtone();
    startCallTimer();
    const remoteVid = document.getElementById('remote-video');
    if (remoteVid) {
        remoteVid.srcObject = stream;
        remoteVid.classList.remove('hidden');
        remoteVid.play().catch(() => {});
    }
}

function createCallRTCPeerConnection() {
    // Use empty iceServers when offline so local LAN host candidates connect instantaneously without STUN wait
    const rtcConfig = navigator.onLine
        ? { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }
        : { iceServers: [] };

    const pc = new RTCPeerConnection(rtcConfig);

    pc.onicecandidate = (event) => {
        if (event.candidate && conn && conn.open) {
            try {
                conn.send({
                    type: 'rtc-call-ice',
                    candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate
                });
            } catch (e) {}
        }
    };

    pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
            attachRemoteStream(event.streams[0]);
        } else {
            const inboundStream = new MediaStream([event.track]);
            attachRemoteStream(inboundStream);
        }
    };

    pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === 'failed' || st === 'closed') {
            endActiveCall(false);
        }
    };

    return pc;
}

async function flushQueuedCallIce() {
    if (!callPeerConnection || !callPeerConnection.remoteDescription) return;
    while (pendingRemoteIceQueue.length > 0) {
        const cand = pendingRemoteIceQueue.shift();
        try {
            await callPeerConnection.addIceCandidate(new RTCIceCandidate(cand));
        } catch (e) {}
    }
}

async function startOutgoingCall(callType) {
    document.getElementById('call-menu')?.classList.add('hidden');

    if (!conn || !conn.open) {
        showToast("Connect with partner first");
        return;
    }
    if (callPeerConnection || pendingOfferPayload) {
        showToast("Already in a call");
        return;
    }

    isMicMuted = false;
    isCamOff = false;
    useFrontCamera = true;
    pendingRemoteIceQueue = [];
    updateCallControlIcons();

    try {
        const stream = await getCallUserMedia(callType);
        openCallOverlay('outgoing', callType, callType === 'video' ? 'Video calling...' : 'Calling...');
        attachLocalStream(stream, callType === 'video');
        startRingtone(false);

        const pc = createCallRTCPeerConnection();
        callPeerConnection = pc;
        stream.getTracks().forEach(track => pc.addTrack(track, stream));

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        // Send offer directly over existing local P2P DataChannel (works without internet!)
        conn.send({
            type: 'rtc-call-offer',
            callType: callType,
            sdp: { type: offer.type, sdp: offer.sdp }
        });
    } catch (err) {
        showToast("Allow camera/mic permission to call");
        endActiveCall(false);
    }
}

function handleIncomingDataChannelCallOffer(data) {
    if (callPeerConnection) {
        if (conn && conn.open) {
            try { conn.send({ type: 'call-reject' }); } catch (e) {}
        }
        return;
    }
    pendingOfferPayload = data;
    pendingRemoteIceQueue = [];
    const callType = data.callType || 'audio';
    currentCallType = callType;
    openCallOverlay('incoming', callType, callType === 'video' ? 'Incoming video call...' : 'Incoming audio call...');
    startRingtone(true);
}

async function acceptIncomingCall() {
    stopRingtone();
    const offerData = pendingOfferPayload;
    pendingOfferPayload = null;
    if (!offerData || !offerData.sdp) {
        endActiveCall(false);
        return;
    }

    const callType = offerData.callType || 'audio';
    isMicMuted = false;
    isCamOff = false;
    useFrontCamera = true;
    updateCallControlIcons();

    try {
        const stream = await getCallUserMedia(callType);
        openCallOverlay('active', callType, 'Connecting...');
        attachLocalStream(stream, callType === 'video');

        const pc = createCallRTCPeerConnection();
        callPeerConnection = pc;
        stream.getTracks().forEach(track => pc.addTrack(track, stream));

        await pc.setRemoteDescription(new RTCSessionDescription(offerData.sdp));
        await flushQueuedCallIce();

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        if (conn && conn.open) {
            conn.send({
                type: 'rtc-call-answer',
                sdp: { type: answer.type, sdp: answer.sdp }
            });
        }
    } catch (err) {
        showToast("Allow camera/mic permission to answer");
        rejectIncomingCall();
    }
}

async function handleIncomingDataChannelCallAnswer(data) {
    if (!callPeerConnection || !data.sdp) return;
    try {
        await callPeerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await flushQueuedCallIce();
    } catch (e) {
        endActiveCall(false);
    }
}

async function handleIncomingDataChannelCallIce(data) {
    if (!data.candidate) return;
    if (callPeerConnection && callPeerConnection.remoteDescription) {
        try {
            await callPeerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch (e) {}
    } else {
        pendingRemoteIceQueue.push(data.candidate);
    }
}

function rejectIncomingCall() {
    stopRingtone();
    pendingOfferPayload = null;
    pendingRemoteIceQueue = [];
    if (conn && conn.open) {
        try { conn.send({ type: 'call-reject' }); } catch (e) {}
    }
    endActiveCall(false);
}

function endActiveCall(notifyPeer = true) {
    stopRingtone();
    stopCallTimer();
    pendingOfferPayload = null;
    pendingRemoteIceQueue = [];

    if (notifyPeer && conn && conn.open) {
        try { conn.send({ type: 'call-end' }); } catch (e) {}
    }

    if (callPeerConnection) {
        try { callPeerConnection.close(); } catch (e) {}
        callPeerConnection = null;
    }
    if (localMediaStream) {
        localMediaStream.getTracks().forEach(t => t.stop());
        localMediaStream = null;
    }

    const localVid = document.getElementById('local-video');
    const remoteVid = document.getElementById('remote-video');
    if (localVid) { localVid.srcObject = null; localVid.classList.add('hidden'); }
    if (remoteVid) { remoteVid.srcObject = null; remoteVid.classList.add('hidden'); }

    document.getElementById('call-modal')?.classList.add('hidden');
}

function toggleCallMic() {
    if (!localMediaStream) return;
    isMicMuted = !isMicMuted;
    localMediaStream.getAudioTracks().forEach(t => { t.enabled = !isMicMuted; });
    updateCallControlIcons();
}

function toggleCallCam() {
    if (!localMediaStream) return;
    isCamOff = !isCamOff;
    localMediaStream.getVideoTracks().forEach(t => { t.enabled = !isCamOff; });
    updateCallControlIcons();
}

async function switchCallCamera() {
    if (!localMediaStream || currentCallType !== 'video') return;
    useFrontCamera = !useFrontCamera;
    try {
        const newStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: useFrontCamera ? 'user' : 'environment' },
            audio: false
        });
        const newVideoTrack = newStream.getVideoTracks()[0];
        const oldVideoTrack = localMediaStream.getVideoTracks()[0];

        if (callPeerConnection) {
            const sender = callPeerConnection.getSenders().find(s => s.track && s.track.kind === 'video');
            if (sender) await sender.replaceTrack(newVideoTrack);
        }

        if (oldVideoTrack) {
            oldVideoTrack.stop();
            localMediaStream.removeTrack(oldVideoTrack);
        }
        localMediaStream.addTrack(newVideoTrack);
        document.getElementById('local-video').srcObject = localMediaStream;
    } catch (e) {
        showToast("Unable to switch camera");
    }
}

function updateCallControlIcons() {
    const micBtn = document.getElementById('btn-toggle-mic');
    const micIcon = document.getElementById('icon-call-mic');
    const camBtn = document.getElementById('btn-toggle-cam');
    const camIcon = document.getElementById('icon-call-cam');

    if (micBtn && micIcon) {
        micIcon.className = isMicMuted ? 'fa-solid fa-microphone-slash text-red-400' : 'fa-solid fa-microphone';
        micBtn.classList.toggle('bg-white', isMicMuted);
        micBtn.classList.toggle('bg-white/15', !isMicMuted);
    }
    if (camBtn && camIcon) {
        camIcon.className = isCamOff ? 'fa-solid fa-video-slash text-red-400' : 'fa-solid fa-video';
        camBtn.classList.toggle('bg-white', isCamOff);
        camBtn.classList.toggle('bg-white/15', !isCamOff);
    }
}

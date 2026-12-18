/**
 * webrtc.js — Core P2P Engine (1-to-1 + Group Mesh up to 10, Offline LAN Calls & One-Time File Drop)
 */
const CHUNK_SIZE = 32 * 1024;
const MAX_GROUP_PEERS = 10;
const CONNECT_TIMEOUT_MS = 90 * 1000;

let peer = null;
let conn = null;               // Primary connection (1-to-1 / host link)
const peersMap = new Map();    // Multi-peer mesh map: basePeerId -> { conn, name, avatar }
let roomMode = localStorage.getItem('zap_room_mode') || '1to1'; // '1to1' | 'group'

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

const incomingTransfers = new Map(); // peerId -> { meta, chunks, received }
const incomingAlbums = new Map();    // albumId -> albumObj

function getActiveMaxFileSize() {
    return (roomMode === 'group' || peersMap.size > 1) ? MAX_GROUP_FILE_SIZE : MAX_1TO1_FILE_SIZE;
}

function getConnectedCount() {
    let count = 0;
    peersMap.forEach(entry => { if (entry.conn?.open) count++; });
    return count;
}

function clearFastDialTimers() {
    fastDialTimers.forEach(t => clearTimeout(t));
    fastDialTimers = [];
}

function schedulePeerReboot(delayMs = 800, showQRIfUnpaired = false, useEphemeralAlias = false) {
    if (rebootTimer) clearTimeout(rebootTimer);
    rebootTimer = setTimeout(() => {
        rebootTimer = null;
        if (localStorage.getItem('zap_paired') === 'true' || isDropModeActive) {
            bootPeerNetwork(showQRIfUnpaired, useEphemeralAlias);
        }
    }, delayMs);
}

function bootPeerNetwork(showQRIfUnpaired, useEphemeralAlias = false) {
    if (rebootTimer) { clearTimeout(rebootTimer); rebootTimer = null; }
    clearFastDialTimers();

    if (peer) {
        try { peer.removeAllListeners(); } catch (e) {}
        try { if (!peer.destroyed) peer.destroy(); } catch (e) {}
        peer = null;
    }

    const partnerId = localStorage.getItem('zap_partner_id');
    if (!isDropModeActive) {
        setStatus(partnerId ? 'Connecting...' : 'Waiting for scan...', 'yellow', false);
    }

    if (typeof Peer === 'undefined') {
        setStatus('Offline mode', 'yellow', false);
        return;
    }

    const activeSignalingId = useEphemeralAlias
        ? `${myPeerId}-r${Math.random().toString(36).substring(2, 6)}`
        : myPeerId;

    const iceConfig = navigator.onLine
        ? { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], iceCandidatePoolSize: 4 }
        : { iceServers: [], iceCandidatePoolSize: 2 };

    try {
        peer = new Peer(activeSignalingId, { debug: 0, config: iceConfig });
    } catch (e) {
        schedulePeerReboot(1000, showQRIfUnpaired, false);
        return;
    }

    peer.on('open', () => {
        if (!isDropModeActive) generateQR(myPeerId);
        if (showQRIfUnpaired && !localStorage.getItem('zap_partner_id') && !isDropModeActive) {
            openQRModal();
        }
        if (isDropModeActive) {
            connectForFileDrop();
            return;
        }
        startBidirectionalDialer();
        startConnectionWatchdog();
    });

    peer.on('connection', (incomingConn) => {
        const incomingBaseId = (incomingConn.peer || '').replace(/-r[a-z0-9]+$/, '');
        const qrDialogOpen = document.getElementById('qr-dialog')?.style.display === 'flex';
        const savedPartner = localStorage.getItem('zap_partner_id');

        // Allow incoming One-Time File Drop connections
        if (incomingConn.metadata?.purpose === 'file-drop') {
            handleIncomingFileDropConnection(incomingConn);
            return;
        }

        // Enforce Group Size Limit (Max 10)
        if (roomMode === 'group') {
            if (!peersMap.has(incomingBaseId) && getConnectedCount() >= MAX_GROUP_PEERS - 1) {
                incomingConn.on('open', () => {
                    incomingConn.send({ type: 'room-full' });
                    setTimeout(() => incomingConn.close(), 300);
                });
                return;
            }
        } else {
            // 1-to-1 Mode: Accept if unpaired, matches saved partner, or host has QR open to pair new device
            if (savedPartner && incomingBaseId !== savedPartner && !qrDialogOpen) {
                incomingConn.close();
                return;
            }
            if (qrDialogOpen && incomingBaseId !== savedPartner) {
                localStorage.setItem('zap_partner_id', incomingBaseId);
                loadMessagesFromDB(incomingBaseId);
            }
        }

        attachPeerConnection(incomingConn, incomingBaseId);
    });

    peer.on('disconnected', () => {
        if (peer && !peer.destroyed) {
            try { peer.reconnect(); } catch (e) { schedulePeerReboot(800, showQRIfUnpaired, false); }
        }
    });

    peer.on('close', () => {
        isPartnerOnline = false;
        schedulePeerReboot(800, showQRIfUnpaired, false);
    });

    peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
            bootPeerNetwork(showQRIfUnpaired, true);
            return;
        }
        if (err.type === 'peer-unavailable') {
            if (!connectTimedOut && getConnectedCount() === 0 && !isDropModeActive) {
                isPartnerOnline = false;
                setStatus('Waiting for partner...', 'yellow', false);
            }
            return;
        }
        if (!isDropModeActive) {
            isPartnerOnline = false;
            setStatus('Reconnecting...', 'yellow', false);
        }
        schedulePeerReboot(1000, showQRIfUnpaired, false);
    });
}

function stopDialingForTimeout() {
    if (reconnectLoop) { clearInterval(reconnectLoop); reconnectLoop = null; }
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
        if (Date.now() - dialStartedAt > CONNECT_TIMEOUT_MS) {
            stopDialingForTimeout();
            return;
        }
        if (pendingAttempt && !pendingAttempt.open && (Date.now() - (pendingAttempt._startedAt || 0) < 1400)) return;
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
                pendingAttempt = null;
                attachPeerConnection(attempt, partnerId);
            });
            attempt.on('error', () => { if (pendingAttempt === attempt) pendingAttempt = null; });
        } catch (e) {}
    };

    tryDial();
    fastDialTimers.push(setTimeout(tryDial, 250));
    fastDialTimers.push(setTimeout(tryDial, 650));
    fastDialTimers.push(setTimeout(tryDial, 1200));
    reconnectLoop = setInterval(tryDial, 1600);
}

function isIceHealthy(connection) {
    if (!connection || !connection.open) return false;
    const pc = connection.peerConnection;
    if (!pc) return true;
    const st = pc.iceConnectionState;
    return st !== 'disconnected' && st !== 'failed' && st !== 'closed';
}

function startConnectionWatchdog() {
    if (watchdogLoop) clearInterval(watchdogLoop);
    watchdogLoop = setInterval(() => {
        if (localStorage.getItem('zap_paired') !== 'true' || connectTimedOut) return;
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
            const pingTimedOut = isPartnerOnline && lastPongReceived > 0 && (Date.now() - lastPongReceived > 8500);
            if (iceDead || pingTimedOut) {
                try { conn.close(); } catch (e) {}
                conn = null;
                if (getConnectedCount() === 0) {
                    isPartnerOnline = false;
                    setStatus('Waiting for partner...', 'yellow', false);
                }
                return;
            }
            if (conn.open) {
                try { conn.send({ type: 'ping' }); } catch (e) {}
            }
        }
    }, 2500);
}

function broadcastPacket(packet, excludePeerId = null) {
    peersMap.forEach((entry, pid) => {
        if (pid === excludePeerId) return;
        if (entry.conn?.open) {
            try { entry.conn.send(packet); } catch (e) {}
        }
    });
}

function updateRoomHeaderStatus() {
    const count = getConnectedCount();
    if (roomMode === 'group' || count > 1) {
        updatePeerAvatarUI('');
        const icon = document.getElementById('peer-avatar-icon');
        if (icon) icon.className = 'fa-solid fa-users text-emerald-300';
        const peerEl = document.getElementById('peer-name-display');
        if (peerEl) peerEl.innerText = localStorage.getItem('zap_group_name') || 'Group Room';
        setStatus(`${count + 1} online`, 'green', false);
    } else if (count === 1) {
        const icon = document.getElementById('peer-avatar-icon');
        if (icon) icon.className = 'fa-solid fa-crown';
        setStatus('Connected', 'green', false);
    } else {
        setStatus('Waiting for partner...', 'yellow', false);
    }
}

function attachPeerConnection(activeConn, basePeerId) {
    if (roomMode === '1to1' && conn && conn !== activeConn) {
        try { conn.close(); } catch (e) {}
    }
    conn = activeConn;
    peersMap.set(basePeerId, { conn: activeConn, name: 'Partner', avatar: '' });

    const activate = async () => {
        isPartnerOnline = true;
        connectTimedOut = false;
        lastPongReceived = Date.now();
        if (reconnectLoop) { clearInterval(reconnectLoop); reconnectLoop = null; }
        clearFastDialTimers();
        closeQRModal();

        const prevPartnerId = localStorage.getItem('zap_partner_id') || '';
        if (roomMode === '1to1' && basePeerId) {
            localStorage.setItem('zap_partner_id', basePeerId);
            if (basePeerId !== prevPartnerId) await loadMessagesFromDB(basePeerId);
        }
        localStorage.setItem('zap_paired', 'true');
        updateRoomHeaderStatus();

        activeConn.send({
            type: 'handshake',
            deviceName: myDeviceName,
            peerId: myPeerId,
            avatar: (typeof myAvatarData !== 'undefined' ? myAvatarData : ''),
            roomMode: roomMode
        });

        await flushPendingQueue();
    };

    if (activeConn.open) activate();
    else activeConn.on('open', activate);

    activeConn.on('data', async (data) => {
        lastPongReceived = Date.now();

        if (data.type === 'ping') {
            if (activeConn.open) try { activeConn.send({ type: 'pong' }); } catch (e) {}
            return;
        }
        if (data.type === 'pong') return;

        if (data.type === 'room-full') {
            showToast('Room is full (Max 10 people)');
            setStatus('Room full', 'red', true);
            return;
        }

        if (data.type === 'handshake' || data.type === 'profile-update') {
            const cleanId = (data.peerId || basePeerId || '').replace(/-r[a-z0-9]+$/, '');
            const entry = peersMap.get(cleanId) || { conn: activeConn, name: 'Device', avatar: '' };
            entry.name = data.deviceName || entry.name;
            if (typeof data.avatar === 'string') entry.avatar = data.avatar;
            peersMap.set(cleanId, entry);

            if (data.roomMode === 'group') roomMode = 'group';

            if (roomMode === '1to1') {
                if (data.deviceName) {
                    localStorage.setItem('zap_peer_name', data.deviceName);
                    const peerEl = document.getElementById('peer-name-display');
                    if (peerEl) peerEl.innerText = data.deviceName;
                }
                if (typeof data.avatar === 'string') {
                    if (data.avatar) localStorage.setItem('zap_peer_dp', data.avatar);
                    else localStorage.removeItem('zap_peer_dp');
                    updatePeerAvatarUI(data.avatar);
                }
                if (cleanId) recordConnectionHistory(cleanId, data.deviceName || 'Device', data.avatar || '');
            }
            updateRoomHeaderStatus();
            if (data.type === 'handshake') {
                closeQRModal();
                await flushPendingQueue();
            }
            return;
        }

        if (data.type === 'typing') {
            if (isPartnerOnline) {
                if (data.isTyping) {
                    const who = data.name || peersMap.get(basePeerId)?.name || 'Someone';
                    setStatus(`${who} is typing...`, 'green', false);
                } else {
                    updateRoomHeaderStatus();
                }
            }
            return;
        }

        if (data.type === 'kicked') {
            wipeCurrentRoomLocally('You were removed by the host');
            return;
        }

        if (data.type === 'room-ended') {
            wipeCurrentRoomLocally('Host ended and deleted the room');
            return;
        }

        if (data.type === 'member-left') {
            peersMap.delete(basePeerId);
            showToast(`${data.name || 'A member'} left`);
            updateRoomHeaderStatus();
            return;
        }

        if (data.type === 'ack') {
            const msg = messageMap.get(data.id);
            if (msg) {
                msg.delivered = true;
                await saveMessageToDB(msg);
                const tickEl = document.getElementById(`tick-${data.id}`);
                if (tickEl) tickEl.className = 'fa-solid fa-check-double text-emerald-300 text-[10px]';
            }
            return;
        }

        if (data.type === 'reaction') { applyReactionLocal(data.id, data.emoji, false); return; }
        if (data.type === 'delete') { removeMessageLocal(data.id, false); return; }

        if (data.type === 'call-invite' || data.type === 'rtc-call-offer') { handleIncomingDataChannelCallOffer(data, activeConn); return; }
        if (data.type === 'rtc-call-answer') { handleIncomingDataChannelCallAnswer(data); return; }
        if (data.type === 'rtc-call-ice') { handleIncomingDataChannelCallIce(data); return; }
        if (data.type === 'call-reject') { showToast("Call declined"); endActiveCall(false); return; }
        if (data.type === 'call-end') { showToast("Call ended"); endActiveCall(false); return; }
        if (data.type === 'group-call-active') {
            setGroupCallBlinkUI(true, data.callType || 'video', data.callerName || 'Someone');
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            return;
        }
        if (data.type === 'group-call-ended') {
            setGroupCallBlinkUI(false);
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            return;
        }

        if (data.type === 'text') {
            if (messageMap.has(data.id)) {
                if (activeConn.open) activeConn.send({ type: 'ack', id: data.id });
                return;
            }
            const msgObj = {
                id: data.id,
                chatId: getActivePartnerId(),
                sender: 'peer',
                senderName: data.senderName || peersMap.get(basePeerId)?.name || 'Partner',
                type: 'text',
                text: data.text,
                replyTo: data.replyTo || null,
                timestamp: data.timestamp,
                size: data.text.length * 2
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            if (activeConn.open) activeConn.send({ type: 'ack', id: msgObj.id });
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            return;
        }

        if (data.type === 'file-start') {
            incomingTransfers.set(basePeerId, { meta: data, chunks: [], received: 0 });
            const label = data.albumTotal > 1 ? `Photo ${data.albumIndex + 1}/${data.albumTotal}` : data.name;
            showTransferProgress(label, 0);
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            return;
        }

        if (data.type === 'file-chunk') {
            const tr = incomingTransfers.get(basePeerId);
            if (!tr) return;
            tr.chunks.push(data.chunk);
            tr.received += data.chunk.byteLength;
            const pct = Math.min(100, Math.round((tr.received / tr.meta.fileSize) * 100));
            const label = tr.meta.albumTotal > 1 ? `Photo ${tr.meta.albumIndex + 1}/${tr.meta.albumTotal}` : tr.meta.name;
            showTransferProgress(label, pct);
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            return;
        }

        if (data.type === 'file-end') {
            if (roomMode === 'group') broadcastPacket(data, basePeerId);
            const tr = incomingTransfers.get(basePeerId);
            if (!tr) return;
            incomingTransfers.delete(basePeerId);
            const meta = tr.meta;
            const blob = new Blob(tr.chunks, { type: meta.mimeType });

            if (meta.albumId && meta.albumTotal > 1) {
                if (!incomingAlbums.has(meta.albumId)) {
                    incomingAlbums.set(meta.albumId, {
                        id: meta.albumId,
                        chatId: getActivePartnerId(),
                        sender: 'peer',
                        senderName: meta.senderName || peersMap.get(basePeerId)?.name || 'Partner',
                        type: 'album',
                        caption: meta.caption || '',
                        replyTo: meta.replyTo || null,
                        timestamp: meta.timestamp,
                        items: [],
                        size: 0
                    });
                }
                const album = incomingAlbums.get(meta.albumId);
                album.items.push({ fileName: meta.name, fileSize: meta.fileSize, mimeType: meta.mimeType, blob });
                album.size += meta.fileSize;
                if (album.items.length >= meta.albumTotal) {
                    hideTransferProgress();
                    incomingAlbums.delete(meta.albumId);
                    if (!messageMap.has(album.id)) {
                        messageMap.set(album.id, album);
                        renderMessage(album, true);
                        await saveMessageToDB(album);
                    }
                    if (activeConn.open) activeConn.send({ type: 'ack', id: album.id });
                }
                return;
            }

            hideTransferProgress();
            if (messageMap.has(meta.id)) {
                if (activeConn.open) activeConn.send({ type: 'ack', id: meta.id });
                return;
            }
            const msgObj = {
                id: meta.id,
                chatId: getActivePartnerId(),
                sender: 'peer',
                senderName: meta.senderName || peersMap.get(basePeerId)?.name || 'Partner',
                type: 'file',
                fileName: meta.name,
                fileSize: meta.fileSize,
                mimeType: meta.mimeType,
                caption: meta.caption || '',
                replyTo: meta.replyTo || null,
                blob,
                timestamp: meta.timestamp,
                size: meta.fileSize
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            if (activeConn.open) activeConn.send({ type: 'ack', id: msgObj.id });
        }
    });

    activeConn.on('close', () => {
        peersMap.delete(basePeerId);
        if (conn === activeConn) conn = null;
        if (getConnectedCount() === 0) {
            isPartnerOnline = false;
            setStatus('Waiting for partner...', 'yellow', false);
        } else {
            updateRoomHeaderStatus();
        }
    });
}

// ==============================================================================
// ONE-TIME EXPIRING FILE DROP (HOST RECEIVER)
// ==============================================================================
function handleIncomingFileDropConnection(dropConn) {
    const metaInfo = dropConn.metadata || {};
    const token = metaInfo.token || '';
    const exp = Number(metaInfo.exp || 0);
    const maxMB = Number(metaInfo.maxMB || 10);

    if (!token || isDropTokenUsed(token) || (exp && Date.now() > exp)) {
        dropConn.on('open', () => {
            dropConn.send({ type: 'drop-error', error: 'This drop link has expired or already been used.' });
            setTimeout(() => dropConn.close(), 300);
        });
        return;
    }

    let dropMeta = null;
    let dropChunks = [];

    dropConn.on('data', async (data) => {
        if (data.type === 'drop-start') {
            if (data.fileSize > maxMB * 1024 * 1024) {
                dropConn.send({ type: 'drop-error', error: `File exceeds ${maxMB} MB limit.` });
                return;
            }
            dropMeta = data;
            dropChunks = [];
            showTransferProgress(`Drop: ${data.name}`, 0);
        } else if (data.type === 'drop-chunk' && dropMeta) {
            dropChunks.push(data.chunk);
        } else if (data.type === 'drop-end' && dropMeta) {
            markDropTokenUsed(token);
            hideTransferProgress();
            const blob = new Blob(dropChunks, { type: dropMeta.mimeType });
            const msgObj = {
                id: 'drop-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
                chatId: getActivePartnerId(),
                sender: 'peer',
                senderName: `Drop (${dropMeta.senderName || 'Guest'})`,
                type: 'file',
                fileName: dropMeta.name,
                fileSize: dropMeta.fileSize,
                mimeType: dropMeta.mimeType,
                caption: dropMeta.note || '',
                blob,
                timestamp: Date.now(),
                size: dropMeta.fileSize
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            showToast('One-time file received!');
            dropConn.send({ type: 'drop-done' });
            setTimeout(() => dropConn.close(), 500);
        }
    });
}

// ==============================================================================
// FILE & ALBUM SENDING (Auto 10MB cap in Group Mode, 1GB in 1-to-1)
// ==============================================================================
function handleFileSelect(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    addFilesToAttachmentTray(files);
}

async function sendFileBatch(files, captionText, replySnapshot) {
    if (!files.length) return;
    const isOnline = getConnectedCount() > 0;
    const activeLimit = getActiveMaxFileSize();
    const limitLabel = activeLimit === MAX_GROUP_FILE_SIZE ? '10 MB (Group)' : '1 GB';

    if (isOnline && isSendingQueue) { showToast("Wait for current transfer"); return; }

    const validFiles = files.filter(f => {
        if (f.size > activeLimit) {
            showToast(`${f.name}: Max ${limitLabel}`);
            return false;
        }
        if (!isOnline && f.size > MAX_CACHE_MEDIA_SIZE) {
            showToast(`${f.name}: Offline queue max 5 MB`);
            return false;
        }
        return true;
    });
    if (!validFiles.length) return;

    const imageFiles = validFiles.filter(f => f.type?.startsWith('image/'));
    const otherFiles = validFiles.filter(f => !f.type?.startsWith('image/'));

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
            timestamp,
            size: totalSize,
            items: imageFiles.map(f => ({ fileName: f.name || `photo_${Date.now()}.png`, fileSize: f.size, mimeType: f.type, blob: f }))
        };
        messageMap.set(albumObj.id, albumObj);
        renderMessage(albumObj, true);
        await saveMessageToDB(albumObj);

        if (isOnline) {
            isSendingQueue = true;
            try {
                for (let i = 0; i < imageFiles.length; i++) {
                    await streamFileOverWebRTC(imageFiles[i], {
                        id: `${albumId}-${i}`, albumId, albumIndex: i, albumTotal: imageFiles.length,
                        caption: i === 0 ? captionText : '', replyTo: i === 0 ? replySnapshot : null, timestamp
                    });
                }
            } catch (e) { showToast("Queued for reconnect"); }
            finally { isSendingQueue = false; hideTransferProgress(); }
        } else {
            showToast("Queued — sends when online");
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
    const isOnline = getConnectedCount() > 0;
    const msgId = Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    const timestamp = Date.now();
    const safeName = file.name || `file_${timestamp}`;

    const msgObj = {
        id: msgId, chatId: getActivePartnerId(), sender: 'me', type: 'file',
        fileName: safeName, fileSize: file.size, mimeType: file.type,
        caption, replyTo, delivered: false, blob: file, timestamp, size: file.size
    };
    messageMap.set(msgObj.id, msgObj);
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);

    if (!isOnline) { showToast("Queued — sends when online"); return; }

    isSendingQueue = true;
    try {
        await streamFileOverWebRTC(file, { id: msgId, name: safeName, caption, replyTo, timestamp });
    } catch (e) { showToast("Queued for reconnect"); }
    finally { isSendingQueue = false; hideTransferProgress(); }
}

async function streamFileOverWebRTC(file, meta) {
    const openConns = Array.from(peersMap.values()).map(v => v.conn).filter(c => c?.open);
    if (!openConns.length) throw new Error("Disconnected");

    const fileName = meta.name || file.name || `file_${Date.now()}`;
    const startPkt = {
        type: 'file-start', id: meta.id, senderName: myDeviceName,
        albumId: meta.albumId || null, albumIndex: meta.albumIndex || 0, albumTotal: meta.albumTotal || 1,
        name: fileName, fileSize: file.size, mimeType: file.type,
        caption: meta.caption || '', replyTo: meta.replyTo || null, timestamp: meta.timestamp
    };
    openConns.forEach(c => c.send(startPkt));

    const label = meta.albumTotal > 1 ? `Photo ${meta.albumIndex + 1}/${meta.albumTotal}` : fileName;
    showTransferProgress(label, 0);

    let offset = 0;
    while (offset < file.size) {
        const dc = openConns[0]?.dataChannel;
        if (dc && dc.bufferedAmount > 256 * 1024) {
            await new Promise(r => setTimeout(r, 30));
            continue;
        }
        const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
        openConns.forEach(c => { if (c.open) c.send({ type: 'file-chunk', chunk: buffer }); });
        offset += buffer.byteLength;
        showTransferProgress(label, Math.min(100, Math.round((offset / file.size) * 100)));
    }
    openConns.forEach(c => { if (c.open) c.send({ type: 'file-end', id: meta.id }); });
    await new Promise(r => setTimeout(r, 40));
}

let isFlushingQueue = false;
async function flushPendingQueue() {
    if (isFlushingQueue || getConnectedCount() === 0) return;
    isFlushingQueue = true;
    try {
        const dbPending = await getPendingOutgoingMessages();
        const combined = new Map();
        dbPending.forEach(m => combined.set(m.id, m));
        messageMap.forEach(m => { if (m.sender === 'me' && !m.delivered) combined.set(m.id, m); });
        const queue = Array.from(combined.values()).sort((a, b) => a.timestamp - b.timestamp);
        if (!queue.length) return;

        showToast(`Delivering ${queue.length} queued message${queue.length > 1 ? 's' : ''}...`);
        for (const msg of queue) {
            if (getConnectedCount() === 0) break;
            if (msg.type === 'text') {
                broadcastPacket({ type: 'text', id: msg.id, senderName: myDeviceName, text: msg.text, replyTo: msg.replyTo || null, timestamp: msg.timestamp });
                await new Promise(r => setTimeout(r, 50));
            } else if (msg.type === 'file' && msg.blob) {
                await streamFileOverWebRTC(msg.blob, { id: msg.id, name: msg.fileName, caption: msg.caption || '', replyTo: msg.replyTo || null, timestamp: msg.timestamp });
            } else if (msg.type === 'album' && Array.isArray(msg.items)) {
                for (let i = 0; i < msg.items.length; i++) {
                    if (!msg.items[i].blob) continue;
                    await streamFileOverWebRTC(msg.items[i].blob, {
                        id: `${msg.id}-${i}`, albumId: msg.id, albumIndex: i, albumTotal: msg.items.length,
                        name: msg.items[i].fileName, caption: i === 0 ? (msg.caption || '') : '',
                        replyTo: i === 0 ? (msg.replyTo || null) : null, timestamp: msg.timestamp
                    });
                }
            }
        }
    } catch (e) {}
    finally { isFlushingQueue = false; hideTransferProgress(); }
}

// ==============================================================================
// AUTO-RECOVERY & MANUAL REFRESH
// ==============================================================================
window.addEventListener('online', () => {
    if (localStorage.getItem('zap_paired') === 'true') {
        setStatus('Reconnecting...', 'yellow', false);
        schedulePeerReboot(900, false);
    }
});

window.addEventListener('offline', () => {
    isPartnerOnline = false;
    setStatus('Offline', 'red', true);
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && localStorage.getItem('zap_paired') === 'true') {
        if (!peer || peer.destroyed || peer.disconnected || getConnectedCount() === 0) {
            schedulePeerReboot(400, false);
        } else {
            flushPendingQueue();
        }
    }
});

function manualRefreshConnection() {
    const icon = document.getElementById('header-refresh-icon');
    if (icon) { icon.classList.add('fa-spin'); setTimeout(() => icon.classList.remove('fa-spin'), 1200); }
    showToast("Reconnecting...");
    triggerFastReconnect();
}

// ==============================================================================
// IN-BAND LOCAL P2P AUDIO & VIDEO CALLING (Works 100% offline on LAN/Hotspot!)
// ==============================================================================
let callPeerConnection = null;
let callSignalConn = null;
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
        const beep = () => {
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
        beep();
        ringtoneInterval = setInterval(beep, isIncoming ? 1400 : 2200);
    } catch (e) {}
}

function stopRingtone() {
    if (ringtoneInterval) { clearInterval(ringtoneInterval); ringtoneInterval = null; }
    if (ringAudioCtx) { try { ringAudioCtx.close(); } catch (e) {} ringAudioCtx = null; }
}

function startCallTimer() {
    stopCallTimer();
    callSeconds = 0;
    const timerEl = document.getElementById('call-timer-label');
    const statusEl = document.getElementById('call-status-label');
    if (statusEl) statusEl.innerText = 'Connected';
    if (timerEl) { timerEl.innerText = '00:00'; timerEl.classList.remove('hidden'); }
    callTimerInterval = setInterval(() => {
        callSeconds++;
        const mins = String(Math.floor(callSeconds / 60)).padStart(2, '0');
        const secs = String(callSeconds % 60).padStart(2, '0');
        if (timerEl) timerEl.innerText = `${mins}:${secs}`;
    }, 1000);
}

function stopCallTimer() {
    if (callTimerInterval) { clearInterval(callTimerInterval); callTimerInterval = null; }
    document.getElementById('call-timer-label')?.classList.add('hidden');
}

function openCallOverlay(mode, callType, statusText) {
    currentCallType = callType;
    document.getElementById('call-peer-name').innerText = document.getElementById('peer-name-display')?.innerText || 'Partner';
    document.getElementById('call-status-label').innerText = statusText;
    const inc = document.getElementById('incoming-call-controls');
    const act = document.getElementById('active-call-controls');
    if (mode === 'incoming') {
        inc.classList.remove('hidden'); act.classList.add('hidden');
        document.getElementById('incoming-accept-icon').className = callType === 'video' ? 'fa-solid fa-video' : 'fa-solid fa-phone';
    } else {
        inc.classList.add('hidden'); act.classList.remove('hidden');
    }
    const isVideo = callType === 'video';
    document.getElementById('btn-toggle-cam').style.display = isVideo ? 'flex' : 'none';
    document.getElementById('btn-switch-cam').style.display = isVideo ? 'flex' : 'none';
    document.getElementById('call-avatar-wrap').style.display = isVideo ? 'none' : 'block';
    document.getElementById('call-modal').classList.remove('hidden');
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
    if (localVid) { localVid.srcObject = stream; localVid.classList.toggle('hidden', !isVideo); }
}

function attachRemoteStream(stream) {
    stopRingtone();
    startCallTimer();
    const remoteVid = document.getElementById('remote-video');
    if (remoteVid) { remoteVid.srcObject = stream; remoteVid.classList.remove('hidden'); remoteVid.play().catch(() => {}); }
}

function createCallRTCPeerConnection() {
    const rtcConfig = navigator.onLine ? { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } : { iceServers: [] };
    const pc = new RTCPeerConnection(rtcConfig);
    pc.onicecandidate = (ev) => {
        if (ev.candidate && callSignalConn?.open) {
            try { callSignalConn.send({ type: 'rtc-call-ice', candidate: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate }); } catch (e) {}
        }
    };
    pc.ontrack = (ev) => attachRemoteStream(ev.streams?.[0] || new MediaStream([ev.track]));
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') endActiveCall(false); };
    return pc;
}

async function flushQueuedCallIce() {
    if (!callPeerConnection?.remoteDescription) return;
    while (pendingRemoteIceQueue.length) {
        try { await callPeerConnection.addIceCandidate(new RTCIceCandidate(pendingRemoteIceQueue.shift())); } catch (e) {}
    }
}

async function startOutgoingCall(callType) {
    document.getElementById('call-menu')?.classList.add('hidden');
    if (!conn?.open) { showToast("Connect with partner first"); return; }
    if (callPeerConnection || pendingOfferPayload) { showToast("Already in a call"); return; }

    callSignalConn = conn;
    isMicMuted = false; isCamOff = false; useFrontCamera = true; pendingRemoteIceQueue = [];
    updateCallControlIcons();

    try {
        const stream = await getCallUserMedia(callType);
        openCallOverlay('outgoing', callType, callType === 'video' ? 'Video calling...' : 'Calling...');
        attachLocalStream(stream, callType === 'video');
        startRingtone(false);

        callPeerConnection = createCallRTCPeerConnection();
        stream.getTracks().forEach(t => callPeerConnection.addTrack(t, stream));
        const offer = await callPeerConnection.createOffer();
        await callPeerConnection.setLocalDescription(offer);
        callSignalConn.send({ type: 'rtc-call-offer', callType, sdp: { type: offer.type, sdp: offer.sdp } });
        broadcastPacket({ type: 'group-call-active', callType, callerName: myDeviceName });
    } catch (e) {
        showToast("Allow camera/mic permission");
        endActiveCall(false);
    }
}

function handleIncomingDataChannelCallOffer(data, sourceConn) {
    if (callPeerConnection) { try { sourceConn.send({ type: 'call-reject' }); } catch (e) {} return; }
    callSignalConn = sourceConn;
    pendingOfferPayload = data;
    pendingRemoteIceQueue = [];
    currentCallType = data.callType || 'audio';
    openCallOverlay('incoming', currentCallType, currentCallType === 'video' ? 'Incoming video call...' : 'Incoming audio call...');
    startRingtone(true);
}

async function acceptIncomingCall() {
    stopRingtone();
    const offerData = pendingOfferPayload;
    pendingOfferPayload = null;
    if (!offerData?.sdp) { endActiveCall(false); return; }

    const callType = offerData.callType || 'audio';
    isMicMuted = false; isCamOff = false; useFrontCamera = true;
    updateCallControlIcons();

    try {
        const stream = await getCallUserMedia(callType);
        openCallOverlay('active', callType, 'Connecting...');
        attachLocalStream(stream, callType === 'video');
        callPeerConnection = createCallRTCPeerConnection();
        stream.getTracks().forEach(t => callPeerConnection.addTrack(t, stream));
        await callPeerConnection.setRemoteDescription(new RTCSessionDescription(offerData.sdp));
        await flushQueuedCallIce();
        const answer = await callPeerConnection.createAnswer();
        await callPeerConnection.setLocalDescription(answer);
        if (callSignalConn?.open) callSignalConn.send({ type: 'rtc-call-answer', sdp: { type: answer.type, sdp: answer.sdp } });
    } catch (e) {
        showToast("Allow camera/mic permission");
        rejectIncomingCall();
    }
}

async function handleIncomingDataChannelCallAnswer(data) {
    if (!callPeerConnection || !data.sdp) return;
    try { await callPeerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp)); await flushQueuedCallIce(); } catch (e) { endActiveCall(false); }
}

async function handleIncomingDataChannelCallIce(data) {
    if (!data.candidate) return;
    if (callPeerConnection?.remoteDescription) {
        try { await callPeerConnection.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (e) {}
    } else {
        pendingRemoteIceQueue.push(data.candidate);
    }
}

function rejectIncomingCall() {
    stopRingtone(); pendingOfferPayload = null; pendingRemoteIceQueue = [];
    if (callSignalConn?.open) try { callSignalConn.send({ type: 'call-reject' }); } catch (e) {}
    endActiveCall(false);
}

function endActiveCall(notifyPeer = true) {
    stopRingtone(); stopCallTimer(); pendingOfferPayload = null; pendingRemoteIceQueue = [];
    if (notifyPeer) {
        if (callSignalConn?.open) try { callSignalConn.send({ type: 'call-end' }); } catch (e) {}
        broadcastPacket({ type: 'group-call-ended' });
    }
    setGroupCallBlinkUI(false);
    if (callPeerConnection) { try { callPeerConnection.close(); } catch (e) {} callPeerConnection = null; }
    if (localMediaStream) { localMediaStream.getTracks().forEach(t => t.stop()); localMediaStream = null; }
    const l = document.getElementById('local-video'), r = document.getElementById('remote-video');
    if (l) { l.srcObject = null; l.classList.add('hidden'); }
    if (r) { r.srcObject = null; r.classList.add('hidden'); }
    document.getElementById('call-modal')?.classList.add('hidden');
}

function toggleCallMic() {
    if (!localMediaStream) return;
    isMicMuted = !isMicMuted;
    localMediaStream.getAudioTracks().forEach(t => t.enabled = !isMicMuted);
    updateCallControlIcons();
}

function toggleCallCam() {
    if (!localMediaStream) return;
    isCamOff = !isCamOff;
    localMediaStream.getVideoTracks().forEach(t => t.enabled = !isCamOff);
    updateCallControlIcons();
}

async function switchCallCamera() {
    if (!localMediaStream || currentCallType !== 'video') return;
    useFrontCamera = !useFrontCamera;
    try {
        const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: useFrontCamera ? 'user' : 'environment' }, audio: false });
        const nt = ns.getVideoTracks()[0], ot = localMediaStream.getVideoTracks()[0];
        const sender = callPeerConnection?.getSenders().find(s => s.track?.kind === 'video');
        if (sender) await sender.replaceTrack(nt);
        if (ot) { ot.stop(); localMediaStream.removeTrack(ot); }
        localMediaStream.addTrack(nt);
        document.getElementById('local-video').srcObject = localMediaStream;
    } catch (e) { showToast("Unable to switch camera"); }
}

function updateCallControlIcons() {
    const micBtn = document.getElementById('btn-toggle-mic'), micIcon = document.getElementById('icon-call-mic');
    const camBtn = document.getElementById('btn-toggle-cam'), camIcon = document.getElementById('icon-call-cam');
    if (micBtn && micIcon) {
        micIcon.className = isMicMuted ? 'fa-solid fa-microphone-slash text-rose-400' : 'fa-solid fa-microphone';
        micBtn.classList.toggle('bg-white', isMicMuted);
        micBtn.classList.toggle('bg-white/15', !isMicMuted);
    }
    if (camBtn && camIcon) {
        camIcon.className = isCamOff ? 'fa-solid fa-video-slash text-rose-400' : 'fa-solid fa-video';
        camBtn.classList.toggle('bg-white', isCamOff);
        camBtn.classList.toggle('bg-white/15', !isCamOff);
    }
}

let liveGroupCallType = 'video';
function setGroupCallBlinkUI(isActive, callType = 'video', callerName = 'Someone') {
    liveGroupCallType = callType;
    const btn = document.getElementById('header-call-btn');
    const banner = document.getElementById('active-call-banner');
    const bannerTxt = document.getElementById('active-call-banner-text');
    const menuJoin = document.getElementById('menu-join-call-btn');
    if (btn) {
        btn.classList.toggle('bg-emerald-500', isActive);
        btn.classList.toggle('text-white', isActive);
        btn.classList.toggle('animate-pulse', isActive);
    }
    if (banner) banner.classList.toggle('hidden', !isActive || !!callPeerConnection);
    if (bannerTxt) bannerTxt.innerText = `${callerName} started a ${callType} call`;
    if (menuJoin) menuJoin.classList.toggle('hidden', !isActive || !!callPeerConnection);
}

function joinActiveGroupCall() {
    document.getElementById('call-menu')?.classList.add('hidden');
    if (pendingOfferPayload) {
        acceptIncomingCall();
    } else {
        startOutgoingCall(liveGroupCallType || 'video');
    }
}

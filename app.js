/**
 * ZAP — WhatsApp-Style P2P Chat, Grouped Photo Albums, Individual Multi-Copy (Max 6) & Live Voice-to-Text
 */
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const MAX_CACHE_MEDIA_SIZE = 5 * 1024 * 1024; // 5 MB
const MAX_DB_STORAGE = 20 * 1024 * 1024; // 20 MB
const RETENTION_DAYS = 7;
const CHUNK_SIZE = 32 * 1024; // 32 KB for ultra-reliable multi-file transfer
const MAX_MULTI_COPY_IMAGES = 6;

let peer = null;
let conn = null;
let html5QrCode = null;
let db = null;
let reconnectLoop = null;
let pendingAttempt = null;
let deferredPrompt = null;

// Message Store & Multi-Select State
const messageMap = new Map();
const selectedIds = new Set();
let activeReply = null;
let currentLightboxList = [];
let currentLightboxIndex = 0;
let currentAlbumMsg = null;
let contextTargetId = null;
let typingTimeout = null;
let isPartnerOnline = false;

// Speech-to-Text State
let recognition = null;
let isListening = false;
let speechBaseText = '';

// Winner Attitude Identity
const titles = ["Apex", "Alpha", "Titan", "Prime", "Royal", "Elite", "Vortex", "Blaze", "Victor", "Zenith"];
const ranks = ["King", "Boss", "Legend", "Champion", "Maverick", "Ace", "Chief", "Phantom", "Striker", "Conqueror"];

let myDeviceName = (localStorage.getItem('zap_device_name') || '').trim();
if (!myDeviceName) {
    myDeviceName = `${titles[Math.floor(Math.random() * titles.length)]}-${ranks[Math.floor(Math.random() * ranks.length)]}`;
    localStorage.setItem('zap_device_name', myDeviceName);
}
const deviceLabelEl = document.getElementById('my-device-label');
if (deviceLabelEl) deviceLabelEl.innerText = myDeviceName;

let myPeerId = (localStorage.getItem('zap_my_peer_id') || '').trim();
if (!myPeerId) {
    myPeerId = 'zap-' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36).slice(-4);
    localStorage.setItem('zap_my_peer_id', myPeerId);
}

/**
 * TOAST HELPER
 */
let toastTimer = null;
function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.innerText = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

/**
 * VIEWPORT & KEYBOARD LOCK
 */
function syncAppHeight() {
    const shell = document.getElementById('app-shell');
    if (!shell) return;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    shell.style.height = `${vh}px`;
    window.scrollTo(0, 0);

    const container = document.getElementById('messages-container');
    if (container) container.scrollTop = container.scrollHeight;
}

window.addEventListener('resize', syncAppHeight);
window.addEventListener('orientationchange', () => setTimeout(syncAppHeight, 100));
if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncAppHeight);
}
document.addEventListener('DOMContentLoaded', syncAppHeight);

/**
 * PWA INSTALL
 */
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
}

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    document.getElementById('install-btn')?.classList.remove('hidden');
    document.getElementById('menu-install-btn')?.classList.remove('hidden');
});

async function installPWA() {
    if (!deferredPrompt) {
        showToast("Browser menu (⋮) -> Install app");
        return;
    }
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
        document.getElementById('install-btn')?.classList.add('hidden');
        document.getElementById('menu-install-btn')?.classList.add('hidden');
    }
    deferredPrompt = null;
}

/**
 * INDEXED-DB (20MB Cap + 7-Day Auto-Cleanup)
 */
function initDB() {
    return new Promise((resolve) => {
        const request = indexedDB.open("ZapP2PDB", 1);
        request.onupgradeneeded = (e) => {
            const database = e.target.result;
            if (!database.objectStoreNames.contains("messages")) {
                database.createObjectStore("messages", { keyPath: "id" });
            }
        };
        request.onsuccess = (e) => {
            db = e.target.result;
            cleanupOldMessages().then(resolve);
        };
        request.onerror = () => resolve();
    });
}

async function cleanupOldMessages() {
    if (!db) return;
    const cutoff = Date.now() - (RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });

    let valid = [];
    for (let msg of all) {
        if (msg.timestamp < cutoff) {
            store.delete(msg.id);
        } else {
            valid.push(msg);
        }
    }

    valid.sort((a, b) => a.timestamp - b.timestamp);
    let totalBytes = valid.reduce((acc, m) => acc + (m.size || 200), 0);
    while (totalBytes > MAX_DB_STORAGE && valid.length > 0) {
        const oldest = valid.shift();
        store.delete(oldest.id);
        totalBytes -= (oldest.size || 200);
    }
    updateStorageUI(totalBytes);
}

async function saveMessageToDB(msgObj) {
    const totalSize = msgObj.size || msgObj.fileSize || 0;
    if ((msgObj.type === 'file' || msgObj.type === 'album') && totalSize > MAX_CACHE_MEDIA_SIZE) return;
    if (!db) return;
    const tx = db.transaction("messages", "readwrite");
    tx.objectStore("messages").put(msgObj);
    tx.oncomplete = () => cleanupOldMessages();
}

async function deleteMessageFromDB(id) {
    if (!db) return;
    const tx = db.transaction("messages", "readwrite");
    tx.objectStore("messages").delete(id);
    tx.oncomplete = () => cleanupOldMessages();
}

async function loadMessagesFromDB() {
    if (!db) return;
    const tx = db.transaction("messages", "readonly");
    const all = await new Promise(res => { tx.objectStore("messages").getAll().onsuccess = e => res(e.target.result); });
    all.sort((a, b) => a.timestamp - b.timestamp);
    const container = document.getElementById('messages-container');
    container.innerHTML = '';
    messageMap.clear();
    all.forEach(msg => {
        messageMap.set(msg.id, msg);
        renderMessage(msg, false);
    });
    container.scrollTop = container.scrollHeight;
}

function updateStorageUI(bytes) {
    const mb = (bytes / (1024 * 1024)).toFixed(2);
    const usageEl = document.getElementById('storage-usage');
    if (usageEl) usageEl.innerText = `${mb} MB / 20 MB`;
}

/**
 * INIT & AUTO-RECONNECT
 */
window.onload = async () => {
    syncAppHeight();
    await initDB();
    const isPaired = localStorage.getItem('zap_paired');
    const savedPeerName = localStorage.getItem('zap_peer_name');

    if (isPaired === 'true') {
        showChatScreen();
        if (savedPeerName) document.getElementById('peer-name-display').innerText = savedPeerName;
        await loadMessagesFromDB();
        bootPeerNetwork(false);
    }
};

window.addEventListener('beforeunload', () => {
    if (conn) conn.close();
    if (peer) peer.destroy();
});

function startCreateRoom() {
    localStorage.setItem('zap_paired', 'true');
    showChatScreen();
    generateQR(myPeerId);
    openQRModal();
    bootPeerNetwork(false);
}

/**
 * QR SCANNER
 */
async function startScanQR() {
    const modal = document.getElementById('scanner-modal');
    const statusEl = document.getElementById('scanner-status');
    modal.style.display = 'flex';
    statusEl.innerText = 'Starting camera...';

    try {
        if (html5QrCode) {
            try { await html5QrCode.stop(); } catch (e) {}
            html5QrCode.clear();
        }

        html5QrCode = new Html5Qrcode("qr-reader", {
            formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
            verbose: false
        });

        const onScanSuccess = (decodedText) => {
            const cleanId = decodedText.trim();
            if (!cleanId.startsWith('zap-')) return;
            stopScanQR();
            localStorage.setItem('zap_paired', 'true');
            localStorage.setItem('zap_partner_id', cleanId);
            showChatScreen();
            bootPeerNetwork(false);
        };

        const config = {
            fps: 15,
            qrbox: (w, h) => {
                const size = Math.floor(Math.min(w, h) * 0.72);
                return { width: Math.max(180, size), height: Math.max(180, size) };
            }
        };

        try {
            await html5QrCode.start({ facingMode: "environment" }, config, onScanSuccess, () => {});
            statusEl.innerText = '';
        } catch (envErr) {
            const cameras = await Html5Qrcode.getCameras();
            if (!cameras || cameras.length === 0) throw new Error("No camera found");
            const backCam = cameras.find(c => /back|rear|environment/i.test(c.label)) || cameras[cameras.length - 1];
            await html5QrCode.start(backCam.id, config, onScanSuccess, () => {});
            statusEl.innerText = '';
        }
    } catch (err) {
        statusEl.innerText = '';
        showToast("Camera permission denied");
        stopScanQR();
    }
}

async function stopScanQR() {
    document.getElementById('scanner-modal').style.display = 'none';
    if (html5QrCode) {
        try {
            await html5QrCode.stop();
            html5QrCode.clear();
        } catch (e) {}
    }
}

/**
 * PEER NETWORK & BIDIRECTIONAL DIALER
 */
function bootPeerNetwork(showQRIfUnpaired) {
    if (peer && !peer.destroyed) peer.destroy();

    const partnerId = localStorage.getItem('zap_partner_id');
    setStatus(partnerId ? 'Connecting...' : 'Waiting for scan...', 'yellow');

    if (typeof Peer === 'undefined') {
        setStatus('Network library blocked', 'yellow');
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

/**
 * P2P DATA CHANNEL
 */
let incomingTransfer = null;
let incomingChunks = [];
let receivedBytes = 0;
const incomingAlbums = new Map();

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
            document.getElementById('peer-name-display').innerText = data.deviceName;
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

/**
 * LIVE SPEECH-TO-TEXT
 */
function toggleSpeechToText() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        showToast("Voice typing not supported");
        return;
    }

    if (isListening && recognition) {
        recognition.stop();
        return;
    }

    const input = document.getElementById('msg-input');
    const micBtn = document.getElementById('mic-btn');
    const micIcon = document.getElementById('mic-icon');

    recognition = new SpeechRecognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = true;
    recognition.continuous = true;

    speechBaseText = input.value ? input.value.trim() + ' ' : '';

    recognition.onstart = () => {
        isListening = true;
        micBtn.classList.add('bg-red-100', 'text-red-600', 'animate-pulse');
        micIcon.className = 'fa-solid fa-stop text-sm';
        showToast("Listening...");
    };

    recognition.onresult = (event) => {
        let fullSession = '';
        for (let i = 0; i < event.results.length; i++) {
            fullSession += event.results[i][0].transcript;
        }
        input.value = speechBaseText + fullSession;
        autoResizeTextarea(input);
    };

    recognition.onerror = (e) => {
        if (e.error !== 'aborted') showToast("Mic error: " + e.error);
    };

    recognition.onend = () => {
        isListening = false;
        micBtn.classList.remove('bg-red-100', 'text-red-600', 'animate-pulse');
        micIcon.className = 'fa-solid fa-microphone text-base';
        input.focus();
    };

    recognition.start();
}

/**
 * INPUT TYPING & SEND TEXT
 */
function autoResizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 96) + 'px';
}

let lastTypingSent = 0;
function handleInputTyping(el) {
    autoResizeTextarea(el);
    if (!conn || !conn.open) return;
    const now = Date.now();
    if (now - lastTypingSent > 1500) {
        lastTypingSent = now;
        conn.send({ type: 'typing', isTyping: true });
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => {
            if (conn && conn.open) conn.send({ type: 'typing', isTyping: false });
        }, 2000);
    }
}

async function sendText() {
    if (isListening && recognition) recognition.stop();

    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text) return;

    const msgObj = {
        id: Date.now() + '-' + Math.random().toString(36).substr(2, 5),
        sender: 'me',
        type: 'text',
        text: text,
        replyTo: activeReply,
        delivered: false,
        timestamp: Date.now(),
        size: text.length * 2
    };

    input.value = '';
    input.style.height = 'auto';
    input.focus();
    cancelReply();

    messageMap.set(msgObj.id, msgObj);
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);

    if (conn && conn.open) {
        conn.send({ type: 'typing', isTyping: false });
        conn.send({
            type: 'text',
            id: msgObj.id,
            text: text,
            replyTo: msgObj.replyTo,
            timestamp: msgObj.timestamp
        });
    }
}

/**
 * RELIABLE MULTI-IMAGE GROUPING & SEQUENTIAL FILE STREAMING
 */
let isSendingQueue = false;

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

        // 2+ images selected together -> Group into a single WhatsApp Album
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

        // PDFs / Videos / Docs send individually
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

/**
 * MULTI-SELECT: HOLD (Mobile), CTRL+CLICK / RIGHT-CLICK (Laptop)
 */
function attachInteractionHandlers(el, msgId) {
    let pressTimer = null;
    let moved = false;

    const start = (e) => {
        if (e.target.closest('a, button, video')) return;
        if (e.button && e.button !== 0) return;
        moved = false;
        pressTimer = setTimeout(() => {
            if (!moved) {
                if (navigator.vibrate) navigator.vibrate(25);
                toggleSelectMessage(msgId);
            }
        }, 420);
    };

    const cancel = () => clearTimeout(pressTimer);
    const move = () => { moved = true; clearTimeout(pressTimer); };

    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchend', cancel);
    el.addEventListener('touchmove', move, { passive: true });
    el.addEventListener('mousedown', start);
    el.addEventListener('mouseup', cancel);
    el.addEventListener('mouseleave', cancel);

    el.addEventListener('click', (e) => {
        if (e.ctrlKey || e.metaKey || selectedIds.size > 0) {
            e.preventDefault();
            e.stopPropagation();
            toggleSelectMessage(msgId);
        }
    });

    el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenu(e.clientX, e.clientY, msgId);
    });
}

function openContextMenu(x, y, msgId) {
    contextTargetId = msgId;
    const msg = messageMap.get(msgId);
    const menu = document.getElementById('context-menu');
    const copyBtn = document.getElementById('ctx-copy-btn');
    const dlBtn = document.getElementById('ctx-download-btn');

    const isMedia = msg && (msg.type === 'file' || msg.type === 'album');
    const isPdfOrDoc = msg && msg.type === 'file' && (!msg.mimeType || !msg.mimeType.startsWith('image/'));

    copyBtn.style.display = isPdfOrDoc ? 'none' : 'flex';
    dlBtn.style.display = isMedia ? 'flex' : 'none';

    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 10);
    const top = Math.min(y, window.innerHeight - rect.height - 10);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
}

function closeContextMenu() {
    document.getElementById('context-menu')?.classList.add('hidden');
}

function ctxAction(action) {
    const id = contextTargetId;
    closeContextMenu();
    if (!id) return;

    if (action === 'select') {
        toggleSelectMessage(id);
    } else if (action === 'copy') {
        selectedIds.clear();
        selectedIds.add(id);
        copySelectedItems();
    } else if (action === 'download') {
        selectedIds.clear();
        selectedIds.add(id);
        downloadSelectedMedia();
    } else if (action === 'reply') {
        selectedIds.clear();
        selectedIds.add(id);
        replySelected();
    } else if (action === 'delete') {
        removeMessageLocal(id, true);
    }
}

function toggleSelectMessage(msgId) {
    const rowEl = document.getElementById(`msg-${msgId}`);
    if (!rowEl) return;

    if (selectedIds.has(msgId)) {
        selectedIds.delete(msgId);
        rowEl.classList.remove('msg-selected', 'msg-row-selected');
    } else {
        selectedIds.add(msgId);
        rowEl.classList.add('msg-selected', 'msg-row-selected');
    }
    updateSelectionHeader();
}

function exitSelectionMode() {
    selectedIds.forEach(id => {
        const rowEl = document.getElementById(`msg-${id}`);
        if (rowEl) rowEl.classList.remove('msg-selected', 'msg-row-selected');
    });
    selectedIds.clear();
    updateSelectionHeader();
}

function updateSelectionHeader() {
    const normalHeader = document.getElementById('normal-header');
    const selHeader = document.getElementById('selection-header');

    if (selectedIds.size === 0) {
        selHeader.classList.add('hidden');
        normalHeader.classList.remove('hidden');
        return;
    }

    normalHeader.classList.add('hidden');
    selHeader.classList.remove('hidden');
    document.getElementById('selected-count').innerText = selectedIds.size;

    const single = selectedIds.size === 1;
    document.getElementById('sel-reply-btn').style.display = single ? 'flex' : 'none';
    document.getElementById('quick-reactions').style.display = single ? 'flex' : 'none';

    let hasDownloadable = false;
    let hasCopyable = false;
    selectedIds.forEach(id => {
        const m = messageMap.get(id);
        if (!m) return;
        if (m.type === 'file' || m.type === 'album') hasDownloadable = true;
        if (m.type === 'text' || m.type === 'album' || (m.type === 'file' && m.mimeType && m.mimeType.startsWith('image/'))) {
            hasCopyable = true;
        }
    });
    document.getElementById('sel-download-btn').style.display = hasDownloadable ? 'flex' : 'none';
    document.getElementById('sel-copy-btn').style.display = hasCopyable ? 'flex' : 'none';
}

/**
 * COPY MULTIPLE IMAGES SEPARATELY (NO MERGING, MAX 6 IMAGES)
 */
async function copySelectedItems() {
    if (selectedIds.size === 0) return;

    const selectedMsgs = Array.from(selectedIds)
        .map(id => messageMap.get(id))
        .filter(Boolean)
        .sort((a, b) => a.timestamp - b.timestamp);

    const imageBlobs = [];
    selectedMsgs.forEach(m => {
        if (m.type === 'file' && m.mimeType && m.mimeType.startsWith('image/') && m.blob) {
            imageBlobs.push(m.blob);
        } else if (m.type === 'album' && Array.isArray(m.items)) {
            m.items.forEach(item => {
                if (item.blob) imageBlobs.push(item.blob);
            });
        }
    });

    const textMsgs = selectedMsgs.filter(m => m.type === 'text' || m.caption);

    try {
        if (imageBlobs.length > 0 && navigator.clipboard && window.ClipboardItem) {
            const limitedBlobs = imageBlobs.slice(0, MAX_MULTI_COPY_IMAGES);
            if (imageBlobs.length > MAX_MULTI_COPY_IMAGES) {
                showToast(`Copying first ${MAX_MULTI_COPY_IMAGES} images`);
            }
            await copyImagesSeparatelyToClipboard(limitedBlobs);
        } else if (textMsgs.length > 0) {
            const combinedText = textMsgs.map(m => m.type === 'text' ? m.text : m.caption).join('
');
            await navigator.clipboard.writeText(combinedText);
            showToast(textMsgs.length > 1 ? `${textMsgs.length} messages copied` : "Copied");
        } else {
            showToast("Use Download for files");
        }
    } catch (err) {
        showToast("Clipboard blocked by browser");
    }

    exitSelectionMode();
}

async function copyImagesSeparatelyToClipboard(blobs) {
    const pngBlobs = await Promise.all(blobs.map(b => convertBlobToPng(b)));

    if (pngBlobs.length === 1) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlobs[0] })]);
        showToast("Image copied");
        return;
    }

    try {
        const items = pngBlobs.map(png => new ClipboardItem({ 'image/png': png }));
        await navigator.clipboard.write(items);
        showToast(`${pngBlobs.length} images copied separately`);
        return;
    } catch (multiErr) {
        for (let i = 0; i < pngBlobs.length; i++) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlobs[i] })]);
            if (i < pngBlobs.length - 1) {
                await new Promise(r => setTimeout(r, 140));
            }
        }
        showToast(`${pngBlobs.length} images copied separately`);
    }
}

function convertBlobToPng(blob) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(blob);
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            canvas.toBlob(b => b ? resolve(b) : reject(), 'image/png');
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(); };
        img.src = url;
    });
}

function downloadSelectedMedia() {
    let delay = 0;
    selectedIds.forEach(id => {
        const m = messageMap.get(id);
        if (!m) return;
        if (m.type === 'file' && m.blob) {
            setTimeout(() => triggerBlobDownload(m.blob, m.fileName), delay);
            delay += 180;
        } else if (m.type === 'album' && Array.isArray(m.items)) {
            m.items.forEach(item => {
                if (item.blob) {
                    setTimeout(() => triggerBlobDownload(item.blob, item.fileName), delay);
                    delay += 180;
                }
            });
        }
    });
    exitSelectionMode();
}

function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function deleteSelectedItems() {
    const ids = Array.from(selectedIds);
    exitSelectionMode();
    ids.forEach(id => removeMessageLocal(id, true));
}

function removeMessageLocal(id, broadcast) {
    messageMap.delete(id);
    deleteMessageFromDB(id);
    const el = document.getElementById(`msg-${id}`);
    if (el) el.remove();
    if (broadcast && conn && conn.open) {
        conn.send({ type: 'delete', id });
    }
}

/**
 * ALBUM GALLERY VIEWER (Opens on tapping a grouped photo card)
 */
function openAlbumModal(albumId) {
    if (selectedIds.size > 0) return;
    const album = messageMap.get(albumId);
    if (!album || !album.items) return;

    currentAlbumMsg = album;
    const totalMB = (album.size / (1024 * 1024)).toFixed(2);
    document.getElementById('album-modal-title').innerText = `${album.items.length} Photos`;
    document.getElementById('album-modal-sub').innerText = `${totalMB} MB`;

    const grid = document.getElementById('album-grid-list');
    grid.innerHTML = '';

    album.items.forEach((item, idx) => {
        const url = URL.createObjectURL(item.blob);
        const sizeMB = (item.fileSize / (1024 * 1024)).toFixed(2);
        const cell = document.createElement('div');
        cell.className = 'relative aspect-square rounded-xl overflow-hidden bg-slate-900 border border-white/10 group cursor-pointer';
        cell.innerHTML = `
            <img src="${url}" class="w-full h-full object-cover" style="object-position: center 15%;">
            <div class="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/85 to-transparent flex items-center justify-between text-white text-[11px]">
                <span>${sizeMB} MB</span>
                <button type="button" class="w-7 h-7 rounded-full bg-emerald-600 hover:bg-emerald-500 flex items-center justify-center">
                    <i class="fa-solid fa-download text-[10px]"></i>
                </button>
            </div>
        `;
        cell.querySelector('img').onclick = () => openLightboxWithList(album.items, idx);
        cell.querySelector('button').onclick = (e) => {
            e.stopPropagation();
            triggerBlobDownload(item.blob, item.fileName);
        };
        grid.appendChild(cell);
    });

    document.getElementById('album-modal').classList.remove('hidden');
}

function closeAlbumModal() {
    document.getElementById('album-modal').classList.add('hidden');
    document.getElementById('album-grid-list').innerHTML = '';
    currentAlbumMsg = null;
}

async function copyCurrentAlbumSeparately() {
    if (!currentAlbumMsg || !currentAlbumMsg.items) return;
    const blobs = currentAlbumMsg.items.map(i => i.blob).slice(0, MAX_MULTI_COPY_IMAGES);
    try {
        await copyImagesSeparatelyToClipboard(blobs);
    } catch (e) {
        showToast("Clipboard blocked by browser");
    }
}

function downloadCurrentAlbum() {
    if (!currentAlbumMsg || !currentAlbumMsg.items) return;
    let delay = 0;
    currentAlbumMsg.items.forEach(item => {
        setTimeout(() => triggerBlobDownload(item.blob, item.fileName), delay);
        delay += 180;
    });
}

/**
 * REPLY & REACTIONS
 */
function replySelected() {
    if (selectedIds.size !== 1) return;
    const id = Array.from(selectedIds)[0];
    const msg = messageMap.get(id);
    exitSelectionMode();
    if (!msg) return;

    const senderName = msg.sender === 'me' ? 'You' : (document.getElementById('peer-name-display').innerText || 'Partner');
    let preview = '';
    if (msg.type === 'text') preview = msg.text;
    else if (msg.type === 'album') preview = msg.caption || `🖼️ ${msg.items.length} Photos`;
    else {
        const ext = (msg.fileName.split('.').pop() || 'FILE').toUpperCase();
        preview = msg.caption || (msg.mimeType && msg.mimeType.startsWith('image/') ? '🖼️ Photo' : `📄 ${ext}`);
    }

    activeReply = { id: msg.id, senderName, preview };
    document.getElementById('reply-sender').innerText = senderName;
    document.getElementById('reply-preview').innerText = preview;
    document.getElementById('reply-bar').classList.remove('hidden');
    document.getElementById('msg-input').focus();
}

function cancelReply() {
    activeReply = null;
    document.getElementById('reply-bar').classList.add('hidden');
}

function sendReaction(emoji) {
    if (selectedIds.size !== 1) return;
    const id = Array.from(selectedIds)[0];
    exitSelectionMode();
    applyReactionLocal(id, emoji, true);
}

async function applyReactionLocal(id, emoji, broadcast) {
    const msg = messageMap.get(id);
    if (!msg) return;
    msg.reaction = (msg.reaction === emoji) ? '' : emoji;
    await saveMessageToDB(msg);

    const badge = document.getElementById(`react-${id}`);
    if (badge) {
        if (msg.reaction) {
            badge.innerText = msg.reaction;
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    }

    if (broadcast && conn && conn.open) {
        conn.send({ type: 'reaction', id, emoji });
    }
}

/**
 * FULL-SCREEN MEDIA LIGHTBOX (WhatsApp-style zoom/preview with Prev/Next navigation)
 */
function openLightbox(msgId) {
    if (selectedIds.size > 0) return;
    const msg = messageMap.get(msgId);
    if (!msg || !msg.blob) return;
    openLightboxWithList([{
        blob: msg.blob,
        fileName: msg.fileName,
        fileSize: msg.fileSize,
        mimeType: msg.mimeType
    }], 0);
}

function openLightboxWithList(items, startIndex) {
    currentLightboxList = items;
    currentLightboxIndex = startIndex;
    renderLightboxSlide();
    document.getElementById('lightbox-modal').classList.remove('hidden');
}

function stepLightbox(delta) {
    if (currentLightboxList.length <= 1) return;
    currentLightboxIndex = (currentLightboxIndex + delta + currentLightboxList.length) % currentLightboxList.length;
    renderLightboxSlide();
}

function renderLightboxSlide() {
    const item = currentLightboxList[currentLightboxIndex];
    if (!item) return;

    const url = URL.createObjectURL(item.blob);
    const sizeMB = (item.fileSize / (1024 * 1024)).toFixed(2);

    const counterEl = document.getElementById('lb-counter');
    if (currentLightboxList.length > 1) {
        counterEl.innerText = `${currentLightboxIndex + 1} / ${currentLightboxList.length}`;
        counterEl.classList.remove('hidden');
    } else {
        counterEl.classList.add('hidden');
    }

    document.getElementById('lb-meta').innerText = `${sizeMB} MB`;
    const dlBtn = document.getElementById('lb-download-btn');
    dlBtn.href = url;
    dlBtn.download = item.fileName || 'media';

    const copyBtn = document.getElementById('lb-copy-btn');
    const stage = document.getElementById('lb-stage');
    stage.innerHTML = '';

    const navHTML = currentLightboxList.length > 1 ? `
        <button type="button" onclick="event.stopPropagation(); stepLightbox(-1)" class="absolute left-3 w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center backdrop-blur-sm z-10">
            <i class="fa-solid fa-chevron-left"></i>
        </button>
        <button type="button" onclick="event.stopPropagation(); stepLightbox(1)" class="absolute right-3 w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center backdrop-blur-sm z-10">
            <i class="fa-solid fa-chevron-right"></i>
        </button>
    ` : '';

    if (item.mimeType && item.mimeType.startsWith('image/')) {
        copyBtn.style.display = 'flex';
        stage.innerHTML = `${navHTML}<img src="${url}" class="max-w-full max-h-full object-contain rounded-lg shadow-2xl">`;
    } else if (item.mimeType && item.mimeType.startsWith('video/')) {
        copyBtn.style.display = 'none';
        stage.innerHTML = `${navHTML}<video src="${url}" controls autoplay class="max-w-full max-h-full rounded-lg shadow-2xl"></video>`;
    }
}

function closeLightbox() {
    document.getElementById('lightbox-modal').classList.add('hidden');
    document.getElementById('lb-stage').innerHTML = '';
    currentLightboxList = [];
}

async function copyLightboxImage() {
    const item = currentLightboxList[currentLightboxIndex];
    if (!item || !item.blob) return;
    try {
        const pngBlob = await convertBlobToPng(item.blob);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        showToast("Image copied");
    } catch (e) {
        showToast("Clipboard blocked by browser");
    }
}

/**
 * UI MESSAGE RENDERING (Uniform Square Previews, Grouped Albums, Compact PDFs without filenames)
 */
function formatSize(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function openDocumentFile(msgId) {
    if (selectedIds.size > 0) return;
    const msg = messageMap.get(msgId);
    if (!msg || !msg.blob) return;
    const url = URL.createObjectURL(msg.blob);
    // Open PDF/Doc directly in browser tab if supported, otherwise trigger download
    if (msg.mimeType === 'application/pdf' || (msg.fileName && msg.fileName.toLowerCase().endsWith('.pdf'))) {
        window.open(url, '_blank');
    } else {
        triggerBlobDownload(msg.blob, msg.fileName);
    }
}

function renderMessage(msg, animateAndScroll) {
    const container = document.getElementById('messages-container');
    const isMe = msg.sender === 'me';
    const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const wrapper = document.createElement('div');
    wrapper.id = `msg-${msg.id}`;
    wrapper.className = `flex ${isMe ? 'justify-end' : 'justify-start'} p-0.5 transition-colors ${animateAndScroll ? 'msg-animate' : ''}`;

    const isMediaCard = (msg.type === 'album') || (msg.type === 'file' && msg.mimeType && (msg.mimeType.startsWith('image/') || msg.mimeType.startsWith('video/')));

    const bubble = document.createElement('div');
    bubble.className = `bubble-card max-w-[85%] rounded-2xl ${isMediaCard ? 'p-1.5' : 'px-3 py-2'} shadow-sm text-[14.5px] relative transition-colors ${
        isMe ? 'bg-[#d9fdd3] text-slate-800 rounded-tr-sm' : 'bg-white text-slate-800 rounded-tl-sm'
    }`;

    let replyHTML = '';
    if (msg.replyTo) {
        replyHTML = `
            <div class="mb-1.5 px-2.5 py-1 rounded-lg bg-black/5 border-l-4 border-emerald-600 text-xs">
                <div class="font-bold text-emerald-700 text-[10.5px]">${escapeHTML(msg.replyTo.senderName)}</div>
                <div class="text-slate-600 truncate">${escapeHTML(msg.replyTo.preview)}</div>
            </div>
        `;
    }

    const tickClass = msg.delivered ? 'fa-solid fa-check-double text-sky-500 text-[10px]' : 'fa-solid fa-check text-slate-400 text-[10px]';

    const reactionHTML = `
        <span id="react-${msg.id}" class="${msg.reaction ? '' : 'hidden'} absolute -bottom-2.5 ${isMe ? 'left-2' : 'right-2'} bg-white border border-slate-200 shadow-sm rounded-full px-1.5 py-0.5 text-xs leading-none z-10">
            ${msg.reaction || ''}
        </span>
    `;

    // 1. TEXT MESSAGE
    if (msg.type === 'text') {
        bubble.innerHTML = `
            ${replyHTML}
            <p class="whitespace-pre-wrap break-words leading-snug">${escapeHTML(msg.text)}</p>
            <div class="text-[10px] text-slate-500 text-right mt-1 flex items-center justify-end gap-1">
                <span>${timeStr}</span>
                ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
            </div>
            ${reactionHTML}
        `;
    }
    // 2. GROUPED MULTI-PHOTO ALBUM (WhatsApp Style Square Grid, No File Name)
    else if (msg.type === 'album') {
        const count = msg.items.length;
        const sizeStr = formatSize(msg.size);
        const showCount = Math.min(count, 4);
        const gridClass = count === 2 ? 'album-grid count-2' : 'album-grid';

        let cellsHTML = '';
        for (let i = 0; i < showCount; i++) {
            const url = URL.createObjectURL(msg.items[i].blob);
            const spanClass = (count === 3 && i === 0) ? 'album-cell span-row' : 'album-cell';
            const extraCount = count - 4;
            const overlayHTML = (i === 3 && extraCount > 0)
                ? `<div class="absolute inset-0 bg-black/60 backdrop-blur-[1px] flex items-center justify-center text-white font-bold text-xl">+${extraCount}</div>`
                : '';

            cellsHTML += `
                <div class="${spanClass}">
                    <img src="${url}">
                    ${overlayHTML}
                </div>
            `;
        }

        const captionHTML = msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${escapeHTML(msg.caption)}</p>` : '';

        bubble.innerHTML = `
            ${replyHTML}
            <div onclick="openAlbumModal('${msg.id}')" class="${gridClass} relative">
                ${cellsHTML}
                <div class="absolute top-2 left-2 bg-black/60 backdrop-blur-sm text-white text-[10.5px] font-semibold px-2 py-0.5 rounded-full flex items-center gap-1">
                    <i class="fa-regular fa-images text-[10px]"></i> ${count}
                </div>
            </div>
            ${captionHTML}
            <div class="px-1.5 pt-1 pb-0.5 flex items-center justify-between text-[10px] text-slate-500">
                <span>${sizeStr}</span>
                <div class="flex items-center gap-1">
                    <span>${timeStr}</span>
                    ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
                </div>
            </div>
            ${reactionHTML}
        `;
    }
    // 3. SINGLE FILE (Uniform Square Image/Video WITHOUT Name/Button, OR Compact PDF/File badge WITHOUT long filename)
    else if (msg.type === 'file') {
        const url = URL.createObjectURL(msg.blob);
        const sizeStr = formatSize(msg.fileSize);
        const isImg = msg.mimeType && msg.mimeType.startsWith('image/');
        const isVid = msg.mimeType && msg.mimeType.startsWith('video/');
        const captionHTML = msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${escapeHTML(msg.caption)}</p>` : '';

        if (isImg || isVid) {
            const mediaInner = isImg
                ? `<img src="${url}">`
                : `<video src="${url}"></video>
                   <div class="absolute inset-0 flex items-center justify-center bg-black/20">
                       <div class="w-11 h-11 rounded-full bg-black/65 text-white flex items-center justify-center border border-white/60">
                           <i class="fa-solid fa-play ml-0.5"></i>
                       </div>
                   </div>`;

            bubble.innerHTML = `
                ${replyHTML}
                <div onclick="openLightbox('${msg.id}')" class="square-media-box">
                    ${mediaInner}
                </div>
                ${captionHTML}
                <div class="px-1.5 pt-1 pb-0.5 flex items-center justify-between text-[10px] text-slate-500">
                    <span>${sizeStr}</span>
                    <div class="flex items-center gap-1">
                        <span>${timeStr}</span>
                        ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
                    </div>
                </div>
                ${reactionHTML}
            `;
        } else {
            // PDF / Document: Show only clean type label ("PDF" / ext), size, time & small download icon (NO long filename clutter)
            const isPdf = msg.mimeType === 'application/pdf' || (msg.fileName && msg.fileName.toLowerCase().endsWith('.pdf'));
            const typeLabel = isPdf ? 'PDF' : (msg.fileName.split('.').pop() || 'FILE').toUpperCase().slice(0, 5);
            const iconClass = isPdf ? 'fa-solid fa-file-pdf text-red-600' : 'fa-solid fa-file-lines text-emerald-700';

            bubble.innerHTML = `
                ${replyHTML}
                <div onclick="openDocumentFile('${msg.id}')" class="cursor-pointer flex items-center justify-between gap-3 bg-black/5 hover:bg-black/10 transition px-3 py-2 rounded-xl min-w-[165px]">
                    <div class="flex items-center gap-2.5">
                        <div class="w-8 h-8 rounded-lg bg-white flex items-center justify-center shadow-sm">
                            <i class="${iconClass} text-base"></i>
                        </div>
                        <span class="font-bold text-xs tracking-wide text-slate-800">${escapeHTML(typeLabel)}</span>
                    </div>
                    <a href="${url}" download="${escapeHTML(msg.fileName)}" onclick="event.stopPropagation()" title="Download" class="w-7 h-7 bg-emerald-600 text-white rounded-full flex items-center justify-center shrink-0 hover:bg-emerald-700 shadow-sm">
                        <i class="fa-solid fa-download text-[11px]"></i>
                    </a>
                </div>
                ${captionHTML}
                <div class="pt-1 flex items-center justify-between text-[10px] text-slate-500 gap-3">
                    <span>${sizeStr}</span>
                    <div class="flex items-center gap-1">
                        <span>${timeStr}</span>
                        ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
                    </div>
                </div>
                ${reactionHTML}
            `;
        }
    }

    attachInteractionHandlers(wrapper, msg.id);
    wrapper.appendChild(bubble);
    container.appendChild(wrapper);
    if (animateAndScroll) container.scrollTop = container.scrollHeight;
}

/**
 * NAVIGATION & MENUS
 */
function showChatScreen() {
    document.getElementById('home-screen').style.display = 'none';
    document.getElementById('chat-screen').style.display = 'grid';
    syncAppHeight();
}

function setStatus(text, color) {
    document.getElementById('status-text').innerText = text;
    const dot = document.getElementById('status-dot');
    dot.className = `status-ring relative inline-flex rounded-full h-2 w-2 ${color === 'green' ? 'bg-emerald-400' : 'bg-amber-400'}`;
}

function generateQR(text) {
    const qrBox = document.getElementById('qrcode-container');
    if (!qrBox) return;
    qrBox.innerHTML = '';
    if (typeof QRCode !== 'undefined') {
        new QRCode(qrBox, {
            text: text,
            width: 210,
            height: 210,
            colorDark: "#000000",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.M
        });
    } else {
        const img = document.createElement('img');
        img.src = `https://api.qrserver.com/v1/create-qr-code/?size=210x210&data=${encodeURIComponent(text)}`;
        img.width = 210;
        img.height = 210;
        qrBox.appendChild(img);
    }
}

function openQRModal() {
    generateQR(myPeerId);
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    document.getElementById('qr-dialog')?.classList.remove('hidden');
}

function closeQRModal() {
    document.getElementById('qr-dialog')?.classList.add('hidden');
}

function toggleMenu() {
    document.getElementById('dropdown-menu')?.classList.toggle('hidden');
}

document.addEventListener('click', (e) => {
    const menu = document.getElementById('dropdown-menu');
    if (menu && !menu.classList.contains('hidden') && !e.target.closest('.relative')) {
        menu.classList.add('hidden');
    }
    const ctx = document.getElementById('context-menu');
    if (ctx && !ctx.classList.contains('hidden') && !e.target.closest('#context-menu')) {
        closeContextMenu();
    }
});

function showTransferProgress(name, pct) {
    document.getElementById('transfer-bar').classList.remove('hidden');
    document.getElementById('transfer-filename').innerText = name;
    document.getElementById('transfer-percent').innerText = pct + '%';
    document.getElementById('transfer-progress').style.width = pct + '%';
}

function hideTransferProgress() {
    setTimeout(() => document.getElementById('transfer-bar').classList.add('hidden'), 600);
}

function clearChatOnly() {
    document.getElementById('dropdown-menu').classList.add('hidden');
    if (!confirm("Clear all messages?")) return;
    messageMap.clear();
    document.getElementById('messages-container').innerHTML = '';
    if (db) {
        const tx = db.transaction("messages", "readwrite");
        tx.objectStore("messages").clear();
        tx.oncomplete = () => updateStorageUI(0);
    }
}

function unpairDevice() {
    if (!confirm("Unpair device?")) return;
    if (reconnectLoop) clearInterval(reconnectLoop);
    localStorage.removeItem('zap_paired');
    localStorage.removeItem('zap_partner_id');
    localStorage.removeItem('zap_peer_name');
    if (conn) conn.close();
    if (peer) peer.destroy();
    indexedDB.deleteDatabase("ZapP2PDB");
    location.reload();
}

function escapeHTML(str) {
    return String(str).replace(/[&<>'"]/g, tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag]));
}

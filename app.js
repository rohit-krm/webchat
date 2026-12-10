/**
 * ZAP — WhatsApp-Style P2P Chat, 1GB Share, Multi-Image Copy & Live Speech-to-Text
 */
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const MAX_CACHE_MEDIA_SIZE = 5 * 1024 * 1024; // 5 MB
const MAX_DB_STORAGE = 20 * 1024 * 1024; // 20 MB
const RETENTION_DAYS = 7;
const CHUNK_SIZE = 64 * 1024; // 64 KB

let peer = null;
let conn = null;
let html5QrCode = null;
let db = null;
let reconnectLoop = null;
let pendingAttempt = null;
let deferredPrompt = null;

// Message Store & Multi-Select State
const messageMap = new Map(); // id -> msgObj
const selectedIds = new Set();
let activeReply = null; // { id, senderName, preview }
let currentLightboxMsg = null;
let typingTimeout = null;
let isPartnerOnline = false;

// Speech-to-Text State
let recognition = null;
let isListening = false;
let speechBaseText = '';

// Winner Attitude Identity
const titles = ["Apex", "Alpha", "Titan", "Prime", "Royal", "Elite", "Vortex", "Blaze", "Victor", "Zenith"];
const ranks = ["King", "Boss", "Legend", "Champion", "Maverick", "Ace", "Chief", "Phantom", "Striker", "Conqueror"];

let myDeviceName = localStorage.getItem('zap_device_name');
if (!myDeviceName) {
    myDeviceName = `${titles[Math.floor(Math.random() * titles.length)]}-${ranks[Math.floor(Math.random() * ranks.length)]}`;
    localStorage.setItem('zap_device_name', myDeviceName);
}
const deviceLabelEl = document.getElementById('my-device-label');
if (deviceLabelEl) deviceLabelEl.innerText = myDeviceName;

let myPeerId = localStorage.getItem('zap_my_peer_id');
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
    el.innerText = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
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
    if (msgObj.type === 'file' && msgObj.fileSize > MAX_CACHE_MEDIA_SIZE) return;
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
    bootPeerNetwork(true);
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
 * P2P DATA CHANNEL (Messages, Files, Receipts, Typing, Reactions, Delete)
 */
let incomingFile = null;
let incomingChunks = [];
let receivedBytes = 0;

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
            incomingFile = data;
            incomingChunks = [];
            receivedBytes = 0;
            showTransferProgress(data.name, 0);
            return;
        }

        if (data.type === 'file-chunk') {
            incomingChunks.push(data.chunk);
            receivedBytes += data.chunk.byteLength;
            const pct = Math.min(100, Math.round((receivedBytes / incomingFile.fileSize) * 100));
            showTransferProgress(incomingFile.name, pct);
            return;
        }

        if (data.type === 'file-end') {
            hideTransferProgress();
            const blob = new Blob(incomingChunks, { type: incomingFile.mimeType });
            const msgObj = {
                id: incomingFile.id,
                sender: 'peer',
                type: 'file',
                fileName: incomingFile.name,
                fileSize: incomingFile.fileSize,
                mimeType: incomingFile.mimeType,
                caption: incomingFile.caption || '',
                replyTo: incomingFile.replyTo || null,
                blob: blob,
                timestamp: incomingFile.timestamp,
                size: incomingFile.fileSize
            };
            messageMap.set(msgObj.id, msgObj);
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            if (conn && conn.open) conn.send({ type: 'ack', id: msgObj.id });
            incomingFile = null;
            incomingChunks = [];
        }
    });

    conn.on('close', () => {
        conn = null;
        isPartnerOnline = false;
        setStatus('Offline • Auto-reconnecting', 'yellow');
    });
}

/**
 * LIVE SPEECH-TO-TEXT (On-the-spot editable before sending)
 */
function toggleSpeechToText() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        showToast("Voice typing not supported in this browser");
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
    recognition.lang = 'en-IN'; // Understands Indian English + Hindi seamlessly
    recognition.interimResults = true;
    recognition.continuous = true;

    speechBaseText = input.value ? input.value.trim() + ' ' : '';

    recognition.onstart = () => {
        isListening = true;
        micBtn.classList.add('bg-red-100', 'text-red-600', 'animate-pulse');
        micIcon.className = 'fa-solid fa-stop text-sm';
        showToast("Listening... Speak now");
    };

    recognition.onresult = (event) => {
        let transcript = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
            transcript += event.results[i][0].transcript;
        }
        // Build full interim + final text from current session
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
        input.focus(); // Focus input so user can immediately edit & send
    };

    recognition.start();
}

/**
 * INPUT TYPING, AUTO-RESIZE & SEND TEXT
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
 * SEND SINGLE OR MULTIPLE FILES (Up to 1GB each)
 */
async function handleFileSelect(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;

    if (!conn || !conn.open) {
        showToast("Partner offline");
        return;
    }

    const input = document.getElementById('msg-input');
    const captionText = input.value.trim();
    if (captionText) {
        input.value = '';
        input.style.height = 'auto';
    }
    const replySnapshot = activeReply;
    cancelReply();

    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (file.size > MAX_FILE_SIZE) {
            showToast(`${file.name} exceeds 1 GB`);
            continue;
        }
        const caption = (i === 0) ? captionText : '';
        await sendSingleFile(file, caption, i === 0 ? replySnapshot : null);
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

    conn.send({
        type: 'file-start',
        id: msgId,
        name: file.name,
        fileSize: file.size,
        mimeType: file.type,
        caption: caption,
        replyTo: replyTo,
        timestamp: timestamp
    });

    let offset = 0;
    showTransferProgress(file.name, 0);

    while (offset < file.size) {
        if (conn.dataChannel.bufferedAmount > 1024 * 1024) {
            await new Promise(r => setTimeout(r, 50));
            continue;
        }
        const slice = file.slice(offset, offset + CHUNK_SIZE);
        const buffer = await slice.arrayBuffer();
        conn.send({ type: 'file-chunk', chunk: buffer });
        offset += buffer.byteLength;

        const pct = Math.min(100, Math.round((offset / file.size) * 100));
        showTransferProgress(file.name, pct);
    }

    conn.send({ type: 'file-end', id: msgId });
    hideTransferProgress();
}

/**
 * LONG-PRESS MULTI-SELECT & MULTI-IMAGE COPY
 */
function attachLongPressHandlers(el, msgId) {
    let pressTimer = null;
    let moved = false;

    const start = (e) => {
        if (e.target.closest('a, button, video')) return;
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
        if (selectedIds.size > 0) {
            e.preventDefault();
            e.stopPropagation();
            toggleSelectMessage(msgId);
        }
    });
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

    // Show reply & emoji reactions only when 1 item is selected
    const single = selectedIds.size === 1;
    document.getElementById('sel-reply-btn').style.display = single ? 'flex' : 'none';
    document.getElementById('quick-reactions').style.display = single ? 'flex' : 'none';

    // Show download button if at least one selected item is a file
    let hasFile = false;
    selectedIds.forEach(id => {
        const m = messageMap.get(id);
        if (m && m.type === 'file') hasFile = true;
    });
    document.getElementById('sel-download-btn').style.display = hasFile ? 'flex' : 'none';
}

/**
 * COPY MULTIPLE IMAGES / TEXTS AT ONCE
 */
async function copySelectedItems() {
    if (selectedIds.size === 0) return;

    const selectedMsgs = Array.from(selectedIds)
        .map(id => messageMap.get(id))
        .filter(Boolean)
        .sort((a, b) => a.timestamp - b.timestamp);

    const imageMsgs = selectedMsgs.filter(m => m.type === 'file' && m.mimeType && m.mimeType.startsWith('image/'));
    const textMsgs = selectedMsgs.filter(m => m.type === 'text' || m.caption);

    try {
        if (imageMsgs.length > 0 && navigator.clipboard && window.ClipboardItem) {
            // Convert all selected images to PNG blobs
            const pngBlobs = await Promise.all(imageMsgs.map(m => convertBlobToPng(m.blob)));

            if (pngBlobs.length === 1) {
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlobs[0] })]);
                showToast("Image copied");
            } else {
                // Stitch multiple selected images cleanly into one composite PNG so pasting anywhere drops ALL selected images together
                const stitchedBlob = await stitchImagesToGrid(pngBlobs);
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': stitchedBlob })]);
                showToast(`${pngBlobs.length} images copied`);
            }
        } else if (textMsgs.length > 0) {
            const combinedText = textMsgs.map(m => m.type === 'text' ? m.text : m.caption).join('
');
            await navigator.clipboard.writeText(combinedText);
            showToast(textMsgs.length > 1 ? `${textMsgs.length} messages copied` : "Copied");
        } else {
            showToast("Nothing copyable selected");
        }
    } catch (err) {
        showToast("Copy blocked by browser");
    }

    exitSelectionMode();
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

function stitchImagesToGrid(pngBlobs) {
    return new Promise(async (resolve) => {
        const imgs = await Promise.all(pngBlobs.map(b => new Promise(res => {
            const im = new Image();
            const u = URL.createObjectURL(b);
            im.onload = () => { URL.revokeObjectURL(u); res(im); };
            im.src = u;
        })));

        const cols = imgs.length === 2 ? 2 : Math.ceil(Math.sqrt(imgs.length));
        const rows = Math.ceil(imgs.length / cols);
        const cellW = 800;
        const gap = 12;

        // Calculate row heights preserving aspect ratios
        const rowHeights = [];
        for (let r = 0; r < rows; r++) {
            let maxH = 300;
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (imgs[idx]) {
                    const scaledH = Math.round((imgs[idx].naturalHeight / imgs[idx].naturalWidth) * cellW);
                    if (scaledH > maxH) maxH = Math.min(scaledH, 1200);
                }
            }
            rowHeights.push(maxH);
        }

        const totalW = cols * cellW + (cols + 1) * gap;
        const totalH = rowHeights.reduce((a, b) => a + b, 0) + (rows + 1) * gap;

        const canvas = document.createElement('canvas');
        canvas.width = totalW;
        canvas.height = totalH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, totalW, totalH);

        let y = gap;
        for (let r = 0; r < rows; r++) {
            let x = gap;
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (imgs[idx]) {
                    const im = imgs[idx];
                    const ratio = Math.min(cellW / im.naturalWidth, rowHeights[r] / im.naturalHeight);
                    const drawW = im.naturalWidth * ratio;
                    const drawH = im.naturalHeight * ratio;
                    ctx.drawImage(im, x + (cellW - drawW) / 2, y + (rowHeights[r] - drawH) / 2, drawW, drawH);
                }
                x += cellW + gap;
            }
            y += rowHeights[r] + gap;
        }

        canvas.toBlob(b => resolve(b), 'image/png');
    });
}

function downloadSelectedMedia() {
    selectedIds.forEach(id => {
        const m = messageMap.get(id);
        if (m && m.type === 'file' && m.blob) {
            const url = URL.createObjectURL(m.blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = m.fileName || 'download';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    });
    exitSelectionMode();
}

function deleteSelectedItems() {
    const ids = Array.from(selectedIds);
    exitSelectionMode();
    ids.forEach(id => {
        removeMessageLocal(id, true);
    });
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
 * REPLY & REACTIONS
 */
function replySelected() {
    if (selectedIds.size !== 1) return;
    const id = Array.from(selectedIds)[0];
    const msg = messageMap.get(id);
    exitSelectionMode();
    if (!msg) return;

    const senderName = msg.sender === 'me' ? 'You' : (document.getElementById('peer-name-display').innerText || 'Partner');
    const preview = msg.type === 'text' ? msg.text : (msg.caption || `📎 ${msg.fileName}`);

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
 * FULL-SCREEN MEDIA LIGHTBOX
 */
function openLightbox(msgId) {
    if (selectedIds.size > 0) return;
    const msg = messageMap.get(msgId);
    if (!msg || !msg.blob) return;

    currentLightboxMsg = msg;
    const url = URL.createObjectURL(msg.blob);
    const sizeMB = (msg.fileSize / (1024 * 1024)).toFixed(2);

    document.getElementById('lb-title').innerText = msg.fileName;
    document.getElementById('lb-meta').innerText = `${sizeMB} MB`;
    const dlBtn = document.getElementById('lb-download-btn');
    dlBtn.href = url;
    dlBtn.download = msg.fileName;

    const copyBtn = document.getElementById('lb-copy-btn');
    const stage = document.getElementById('lb-stage');
    stage.innerHTML = '';

    if (msg.mimeType && msg.mimeType.startsWith('image/')) {
        copyBtn.style.display = 'flex';
        stage.innerHTML = `<img src="${url}" class="max-w-full max-h-full object-contain rounded-lg shadow-2xl">`;
    } else if (msg.mimeType && msg.mimeType.startsWith('video/')) {
        copyBtn.style.display = 'none';
        stage.innerHTML = `<video src="${url}" controls autoplay class="max-w-full max-h-full rounded-lg shadow-2xl"></video>`;
    }

    document.getElementById('lightbox-modal').classList.remove('hidden');
}

function closeLightbox() {
    document.getElementById('lightbox-modal').classList.add('hidden');
    document.getElementById('lb-stage').innerHTML = '';
    currentLightboxMsg = null;
}

async function copyLightboxImage() {
    if (!currentLightboxMsg || !currentLightboxMsg.blob) return;
    try {
        const pngBlob = await convertBlobToPng(currentLightboxMsg.blob);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        showToast("Image copied");
    } catch (e) {
        showToast("Copy blocked by browser");
    }
}

/**
 * UI MESSAGE RENDERING
 */
function renderMessage(msg, animateAndScroll) {
    const container = document.getElementById('messages-container');
    const isMe = msg.sender === 'me';
    const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const wrapper = document.createElement('div');
    wrapper.id = `msg-${msg.id}`;
    wrapper.className = `flex ${isMe ? 'justify-end' : 'justify-start'} p-0.5 transition-colors ${animateAndScroll ? 'msg-animate' : ''}`;

    const bubble = document.createElement('div');
    bubble.className = `bubble-card max-w-[82%] rounded-2xl px-3 py-2 shadow-sm text-[14.5px] relative transition-colors ${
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
    const metaHTML = `
        <div class="text-[10px] text-slate-500 text-right mt-1 flex items-center justify-end gap-1">
            <span>${timeStr}</span>
            ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
        </div>
    `;

    const reactionHTML = `
        <span id="react-${msg.id}" class="${msg.reaction ? '' : 'hidden'} absolute -bottom-2.5 ${isMe ? 'left-2' : 'right-2'} bg-white border border-slate-200 shadow-sm rounded-full px-1.5 py-0.5 text-xs leading-none">
            ${msg.reaction || ''}
        </span>
    `;

    if (msg.type === 'text') {
        bubble.innerHTML = `
            ${replyHTML}
            <p class="whitespace-pre-wrap break-words leading-snug">${escapeHTML(msg.text)}</p>
            ${metaHTML}
            ${reactionHTML}
        `;
    } else if (msg.type === 'file') {
        const url = URL.createObjectURL(msg.blob);
        const sizeMB = (msg.fileSize / (1024 * 1024)).toFixed(2);
        const isEphemeral = msg.fileSize > MAX_CACHE_MEDIA_SIZE;
        const isImg = msg.mimeType && msg.mimeType.startsWith('image/');
        const isVid = msg.mimeType && msg.mimeType.startsWith('video/');

        let mediaHTML = '';
        if (isImg) {
            mediaHTML = `
                <div onclick="openLightbox('${msg.id}')" class="relative cursor-pointer group overflow-hidden rounded-xl mb-1.5 bg-slate-100">
                    <img src="${url}" class="max-h-64 w-auto object-cover block">
                </div>
            `;
        } else if (isVid) {
            mediaHTML = `
                <div onclick="openLightbox('${msg.id}')" class="relative cursor-pointer overflow-hidden rounded-xl mb-1.5 bg-black">
                    <video src="${url}" class="max-h-64 w-full object-cover opacity-90"></video>
                    <div class="absolute inset-0 flex items-center justify-center">
                        <div class="w-11 h-11 rounded-full bg-black/60 text-white flex items-center justify-center border border-white/60">
                            <i class="fa-solid fa-play ml-0.5"></i>
                        </div>
                    </div>
                </div>
            `;
        }

        const captionHTML = msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug mt-1 mb-0.5">${escapeHTML(msg.caption)}</p>` : '';

        bubble.innerHTML = `
            ${replyHTML}
            ${mediaHTML}
            <div class="flex items-center justify-between gap-3 bg-black/5 p-2 rounded-xl">
                <div class="overflow-hidden">
                    <div class="font-semibold truncate text-xs">${escapeHTML(msg.fileName)}</div>
                    <div class="text-[10px] text-slate-500">${sizeMB} MB ${isEphemeral ? '• Temp' : ''}</div>
                </div>
                <a href="${url}" download="${escapeHTML(msg.fileName)}" onclick="event.stopPropagation()" class="w-8 h-8 bg-emerald-600 text-white rounded-full flex items-center justify-center shrink-0 hover:bg-emerald-700 shadow">
                    <i class="fa-solid fa-download text-xs"></i>
                </a>
            </div>
            ${captionHTML}
            ${metaHTML}
            ${reactionHTML}
        `;
    }

    attachLongPressHandlers(wrapper, msg.id);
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
    qrBox.innerHTML = '';
    new QRCode(qrBox, {
        text: text,
        width: 210,
        height: 210,
        colorDark: "#000000",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.M
    });
}

function openQRModal() {
    document.getElementById('dropdown-menu').classList.add('hidden');
    document.getElementById('qr-dialog').classList.remove('hidden');
}

function closeQRModal() {
    document.getElementById('qr-dialog').classList.add('hidden');
}

function toggleMenu() {
    document.getElementById('dropdown-menu').classList.toggle('hidden');
}

document.addEventListener('click', (e) => {
    const menu = document.getElementById('dropdown-menu');
    if (menu && !menu.classList.contains('hidden') && !e.target.closest('.relative')) {
        menu.classList.add('hidden');
    }
});

function showTransferProgress(name, pct) {
    document.getElementById('transfer-bar').classList.remove('hidden');
    document.getElementById('transfer-filename').innerText = name;
    document.getElementById('transfer-percent').innerText = pct + '%';
    document.getElementById('transfer-progress').style.width = pct + '%';
}

function hideTransferProgress() {
    setTimeout(() => document.getElementById('transfer-bar').classList.add('hidden'), 800);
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

/**
 * ZAP — P2P Chat & 1GB File Share Core (Mobile Grid Viewport Fix)
 */
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const MAX_CACHE_MEDIA_SIZE = 5 * 1024 * 1024; // 5 MB (Files > 5MB disappear on refresh)
const MAX_DB_STORAGE = 20 * 1024 * 1024; // 20 MB Total Local History Limit
const RETENTION_DAYS = 7; // 7 Days History
const CHUNK_SIZE = 64 * 1024; // 64 KB chunks for stable 1GB P2P transfer

let peer = null;
let conn = null;
let html5QrCode = null;
let db = null;
let reconnectLoop = null;
let pendingAttempt = null;
let deferredPrompt = null;

// 1. Winner Attitude Random Identity Generator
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
 * 2. MOBILE VIEWPORT & KEYBOARD LOCK
 */
function syncAppHeight() {
    const shell = document.getElementById('app-shell');
    if (!shell) return;
    // Use visualViewport height when keyboard opens, otherwise innerHeight (excludes mobile browser bottom bar)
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
 * 3. PWA INSTALLABILITY & SERVICE WORKER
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
        alert("Browser menu (⋮) kholein aur 'Add to Home screen' ya 'Install app' par click karein.");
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
 * 4. INDEXED-DB SETUP (20MB Cap + 7-Day Auto-Cleanup)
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

async function loadMessagesFromDB() {
    if (!db) return;
    const tx = db.transaction("messages", "readonly");
    const all = await new Promise(res => { tx.objectStore("messages").getAll().onsuccess = e => res(e.target.result); });
    all.sort((a, b) => a.timestamp - b.timestamp);
    const container = document.getElementById('messages-container');
    container.innerHTML = '';
    all.forEach(msg => renderMessage(msg, false));
    container.scrollTop = container.scrollHeight;
}

function updateStorageUI(bytes) {
    const mb = (bytes / (1024 * 1024)).toFixed(2);
    const usageEl = document.getElementById('storage-usage');
    if (usageEl) usageEl.innerText = `${mb} MB / 20 MB`;
}

/**
 * 5. INITIALIZATION & AUTO-RECONNECT ON RETURN / REFRESH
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

function startScanQR() {
    document.getElementById('scanner-modal').classList.remove('hidden');
    html5QrCode = new Html5Qrcode("qr-reader");
    html5QrCode.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        (decodedText) => {
            stopScanQR();
            localStorage.setItem('zap_paired', 'true');
            localStorage.setItem('zap_partner_id', decodedText.trim());
            showChatScreen();
            bootPeerNetwork(false);
        },
        () => {}
    ).catch(() => {
        alert("Camera permission denied or unavailable.");
        stopScanQR();
    });
}

function stopScanQR() {
    document.getElementById('scanner-modal').classList.add('hidden');
    if (html5QrCode) html5QrCode.stop().catch(() => {});
}

/**
 * 6. PEER NETWORK & BIDIRECTIONAL AUTO-DIALER
 */
function bootPeerNetwork(showQRIfUnpaired) {
    if (peer && !peer.destroyed) peer.destroy();

    const partnerId = localStorage.getItem('zap_partner_id');
    setStatus(partnerId ? 'Connecting to partner...' : 'Waiting for scan...', 'yellow');

    peer = new Peer(myPeerId, {
        debug: 1,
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
            setStatus('Reconnecting network...', 'yellow');
            peer.reconnect();
        }
    });

    peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
            setStatus('Syncing session...', 'yellow');
            setTimeout(() => bootPeerNetwork(showQRIfUnpaired), 2000);
        } else if (err.type === 'peer-unavailable') {
            if (!conn || !conn.open) {
                setStatus('Partner offline • Auto-reconnecting', 'yellow');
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
 * 7. P2P DATA CHANNEL HANDLERS
 */
let incomingFile = null;
let incomingChunks = [];
let receivedBytes = 0;

function setupConnectionHandlers() {
    const activate = () => {
        setStatus('Connected • Live P2P', 'green');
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

        if (data.type === 'text') {
            const msgObj = {
                id: data.id,
                sender: 'peer',
                type: 'text',
                text: data.text,
                timestamp: data.timestamp,
                size: data.text.length * 2
            };
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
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
                blob: blob,
                timestamp: incomingFile.timestamp,
                size: incomingFile.fileSize
            };
            renderMessage(msgObj, true);
            await saveMessageToDB(msgObj);
            incomingFile = null;
            incomingChunks = [];
        }
    });

    conn.on('close', () => {
        conn = null;
        setStatus('Partner offline • Auto-reconnecting', 'yellow');
    });
}

/**
 * 8. SENDING TEXT & 1GB CHUNKED FILES
 */
async function sendText() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text) return;

    const msgObj = {
        id: Date.now() + '-' + Math.random().toString(36).substr(2, 5),
        sender: 'me',
        type: 'text',
        text: text,
        timestamp: Date.now(),
        size: text.length * 2
    };

    input.value = '';
    input.focus();
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);

    if (conn && conn.open) {
        conn.send({ type: 'text', id: msgObj.id, text: text, timestamp: msgObj.timestamp });
    }
}

async function handleFileSelect(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;

    if (file.size > MAX_FILE_SIZE) {
        alert("File 1 GB se badi hai. Maximum 1 GB allowed hai.");
        return;
    }

    if (!conn || !conn.open) {
        alert("Partner abhi offline hai. Connect hone ke baad file bhejein.");
        return;
    }

    const msgId = Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    const timestamp = Date.now();

    const msgObj = {
        id: msgId,
        sender: 'me',
        type: 'file',
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
        blob: file,
        timestamp: timestamp,
        size: file.size
    };
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);

    conn.send({
        type: 'file-start',
        id: msgId,
        name: file.name,
        fileSize: file.size,
        mimeType: file.type,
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
 * 9. UI RENDERING & HELPERS
 */
function renderMessage(msg, animateAndScroll) {
    const container = document.getElementById('messages-container');
    const isMe = msg.sender === 'me';
    const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const wrapper = document.createElement('div');
    wrapper.className = `flex ${isMe ? 'justify-end' : 'justify-start'} ${animateAndScroll ? 'msg-animate' : ''}`;

    const bubble = document.createElement('div');
    bubble.className = `max-w-[82%] rounded-2xl px-3.5 py-2 shadow-sm text-[14.5px] relative ${
        isMe ? 'bg-[#d9fdd3] text-slate-800 rounded-tr-sm' : 'bg-white text-slate-800 rounded-tl-sm'
    }`;

    if (msg.type === 'text') {
        bubble.innerHTML = `
            <p class="whitespace-pre-wrap break-words leading-snug">${escapeHTML(msg.text)}</p>
            <div class="text-[10px] text-slate-500 text-right mt-1 flex items-center justify-end gap-1">
                <span>${timeStr}</span>
                ${isMe ? '<i class="fa-solid fa-check-double text-emerald-600 text-[9px]"></i>' : ''}
            </div>
        `;
    } else if (msg.type === 'file') {
        const url = URL.createObjectURL(msg.blob);
        const sizeMB = (msg.fileSize / (1024 * 1024)).toFixed(2);
        const isEphemeral = msg.fileSize > MAX_CACHE_MEDIA_SIZE;
        let previewHTML = '';

        if (msg.mimeType && msg.mimeType.startsWith('image/')) {
            previewHTML = `<img src="${url}" class="rounded-xl max-h-60 w-auto object-cover mb-1.5 border border-black/5">`;
        } else if (msg.mimeType && msg.mimeType.startsWith('video/')) {
            previewHTML = `<video src="${url}" controls class="rounded-xl max-h-60 w-full mb-1.5"></video>`;
        }

        bubble.innerHTML = `
            ${previewHTML}
            <div class="flex items-center justify-between gap-3 bg-black/5 p-2 rounded-xl">
                <div class="overflow-hidden">
                    <div class="font-semibold truncate text-xs">${escapeHTML(msg.fileName)}</div>
                    <div class="text-[10px] text-slate-500">${sizeMB} MB ${isEphemeral ? '• Temp (Not saved)' : ''}</div>
                </div>
                <a href="${url}" download="${escapeHTML(msg.fileName)}" class="w-8 h-8 bg-emerald-600 text-white rounded-full flex items-center justify-center shrink-0 hover:bg-emerald-700 shadow">
                    <i class="fa-solid fa-download text-xs"></i>
                </a>
            </div>
            <div class="text-[10px] text-slate-500 text-right mt-1">${timeStr}</div>
        `;
    }

    wrapper.appendChild(bubble);
    container.appendChild(wrapper);
    if (animateAndScroll) container.scrollTop = container.scrollHeight;
}

function showChatScreen() {
    document.getElementById('home-screen').style.display = 'none';
    document.getElementById('chat-screen').style.display = 'grid';
    syncAppHeight();
}

function setStatus(text, color) {
    document.getElementById('status-text').innerText = text;
    const dot = document.getElementById('status-dot');
    if (color === 'green') {
        dot.className = 'status-ring relative inline-flex rounded-full h-2 w-2 bg-emerald-400';
    } else {
        dot.className = 'status-ring relative inline-flex rounded-full h-2 w-2 bg-amber-400';
    }
}

function generateQR(text) {
    const qrBox = document.getElementById('qrcode-container');
    qrBox.innerHTML = '';
    new QRCode(qrBox, { text: text, width: 185, height: 185, colorDark: "#064e3b", colorLight: "#ffffff" });
    document.getElementById('room-id-text').innerText = text;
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

function unpairDevice() {
    if (!confirm("Unpair karne se chat history aur connection reset ho jayega. Continue?")) return;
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
    return str.replace(/[&<>'"]/g, tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag]));
}

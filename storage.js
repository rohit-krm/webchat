/**
 * storage.js — IndexedDB (20MB Cap, 7-Day Auto-Cleanup), Separate Multi-Image Copy (Max 6) & Downloads
 */
const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB
const MAX_CACHE_MEDIA_SIZE = 5 * 1024 * 1024; // 5 MB
const MAX_DB_STORAGE = 20 * 1024 * 1024; // 20 MB
const RETENTION_DAYS = 7;
const MAX_MULTI_COPY_IMAGES = 6;

let db = null;
const messageMap = new Map();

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
    if (!msgObj.chatId) {
        msgObj.chatId = getActivePartnerId();
    }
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

function getActivePartnerId() {
    return (localStorage.getItem('zap_partner_id') || '').replace(/-r[a-z0-9]+$/, '');
}

async function loadMessagesFromDB(targetPeerId) {
    if (!db) return;
    const activePeer = (targetPeerId || getActivePartnerId() || '').replace(/-r[a-z0-9]+$/, '');
    const tx = db.transaction("messages", "readonly");
    const all = await new Promise(res => { tx.objectStore("messages").getAll().onsuccess = e => res(e.target.result); });

    // Strictly show ONLY messages belonging to the currently active device (`chatId === activePeer`)
    const filtered = activePeer
        ? all.filter(m => m.chatId === activePeer)
        : [];

    filtered.sort((a, b) => a.timestamp - b.timestamp);
    const container = document.getElementById('messages-container');
    if (container) container.innerHTML = '';
    messageMap.clear();
    filtered.forEach(msg => {
        messageMap.set(msg.id, msg);
        renderMessage(msg, false);
    });
    if (container) container.scrollTop = container.scrollHeight;
}

async function getPendingOutgoingMessages(targetPeerId) {
    if (!db) return [];
    const activePeer = (targetPeerId || getActivePartnerId() || '').replace(/-r[a-z0-9]+$/, '');
    const tx = db.transaction("messages", "readonly");
    const all = await new Promise(res => { tx.objectStore("messages").getAll().onsuccess = e => res(e.target.result); });
    return all
        .filter(m => m.sender === 'me' && !m.delivered && (!activePeer || m.chatId === activePeer))
        .sort((a, b) => a.timestamp - b.timestamp);
}

function updateStorageUI(bytes) {
    const mb = (bytes / (1024 * 1024)).toFixed(2);
    const usageEl = document.getElementById('storage-usage');
    if (usageEl) usageEl.innerText = `${mb} MB / 20 MB`;
}

function formatSize(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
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

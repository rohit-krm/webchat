/**
 * app.js — Single Clean QR, Clipboard Image Paste Tray, Chat UI & Multi-Select Controller
 */
const selectedIds = new Set();
const pendingAttachments = []; // Holds pasted or selected files/images before sending with text
let activeReply = null;
let contextTargetId = null;
let typingTimeout = null;
let deferredPrompt = null;
let html5QrCode = null;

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

function generateUniqueDeviceId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return 'zap-' + window.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    }
    const arr = new Uint32Array(2);
    if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(arr);
        return 'zap-' + arr[0].toString(36) + arr[1].toString(36) + Date.now().toString(36);
    }
    return 'zap-' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
}

let myPeerId = (localStorage.getItem('zap_my_peer_id') || '').trim();
if (!myPeerId || myPeerId.length < 10) {
    myPeerId = generateUniqueDeviceId();
    localStorage.setItem('zap_my_peer_id', myPeerId);
}

/**
 * TOAST & VIEWPORT LOCK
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
 * SINGLE CLEAN QR GENERATOR (Fixes double QR overlap)
 */
function generateQR(text) {
    const qrBox = document.getElementById('qrcode-container');
    if (!qrBox) return;
    const payload = (text || myPeerId || '').trim();
    qrBox.innerHTML = '';

    if (typeof window.QRCode !== 'undefined') {
        try {
            const tempDiv = document.createElement('div');
            new window.QRCode(tempDiv, {
                text: payload,
                width: 200,
                height: 200,
                colorDark: "#000000",
                colorLight: "#ffffff",
                correctLevel: window.QRCode.CorrectLevel.M
            });
            const canvas = tempDiv.querySelector('canvas');
            if (canvas) {
                const cleanImg = document.createElement('img');
                cleanImg.src = canvas.toDataURL('image/png');
                cleanImg.width = 200;
                cleanImg.height = 200;
                cleanImg.alt = "QR";
                qrBox.appendChild(cleanImg);
                return;
            }
        } catch (e) {}
    }

    const fallbackImg = document.createElement('img');
    fallbackImg.alt = "QR";
    fallbackImg.width = 200;
    fallbackImg.height = 200;
    fallbackImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=4&data=${encodeURIComponent(payload)}`;
    qrBox.appendChild(fallbackImg);
}

function openQRModal() {
    generateQR(myPeerId);
    const menu = document.getElementById('dropdown-menu');
    if (menu) menu.classList.add('hidden');
    const dialog = document.getElementById('qr-dialog');
    if (dialog) {
        dialog.classList.remove('hidden');
        dialog.style.display = 'flex';
    }
}

function closeQRModal() {
    const dialog = document.getElementById('qr-dialog');
    if (dialog) {
        dialog.style.display = 'none';
        dialog.classList.add('hidden');
    }
}

/**
 * CREATE ROOM & QR SCANNER
 */
function proceedCreateRoom() {
    // Rotate a fresh random room token for each new room
    localStorage.setItem('zap_room_token', Math.random().toString(36).substring(2, 8));
    localStorage.setItem('zap_paired', 'true');
    showChatScreen();
    openQRModal();
    bootPeerNetwork(false);
}

function startCreateRoom() {
    // Ask Secret PIN once per device (saved locally after Vercel env verification)
    if (localStorage.getItem('zap_pin_verified') === 'true') {
        proceedCreateRoom();
        return;
    }
    const modal = document.getElementById('pin-modal');
    const input = document.getElementById('secret-pin-input');
    const errEl = document.getElementById('pin-error-msg');
    if (errEl) errEl.classList.add('hidden');
    if (input) input.value = '';
    if (modal) modal.classList.remove('hidden');
    setTimeout(() => input?.focus(), 80);
}

function closePinModal() {
    document.getElementById('pin-modal')?.classList.add('hidden');
}

async function submitRoomPin() {
    const input = document.getElementById('secret-pin-input');
    const errEl = document.getElementById('pin-error-msg');
    const btn = document.getElementById('pin-submit-btn');
    const pin = (input?.value || '').trim();

    if (!pin) {
        if (errEl) { errEl.innerText = 'Please enter PIN'; errEl.classList.remove('hidden'); }
        return;
    }

    if (btn) { btn.disabled = true; btn.innerText = '...'; }
    if (errEl) errEl.classList.add('hidden');

    try {
        const res = await fetch('/api/verify-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
            localStorage.setItem('zap_pin_verified', 'true');
            closePinModal();
            showToast('Unlocked!');
            proceedCreateRoom();
        } else {
            if (errEl) {
                errEl.innerText = data.error || 'Incorrect PIN';
                errEl.classList.remove('hidden');
            }
        }
    } catch (e) {
        if (errEl) {
            errEl.innerText = 'Network error. Try again.';
            errEl.classList.remove('hidden');
        }
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Unlock'; }
    }
}

function getCurrentRoomToken() {
    let token = localStorage.getItem('zap_room_token') || '';
    if (!token) {
        token = Math.random().toString(36).substring(2, 8);
        localStorage.setItem('zap_room_token', token);
    }
    return token;
}

async function copyRoomShareUrl() {
    const baseUrl = window.location.origin + window.location.pathname;
    const token = getCurrentRoomToken();
    const shareUrl = `${baseUrl}?room=${encodeURIComponent(myPeerId)}&code=${token}`;
    try {
        await navigator.clipboard.writeText(shareUrl);
        showToast('Room link copied!');
    } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = shareUrl;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast('Room link copied!');
    }
}

async function startScanQR() {
    const modal = document.getElementById('scanner-modal');
    const statusEl = document.getElementById('scanner-status');
    modal.style.display = 'flex';
    statusEl.innerText = 'Starting camera...';

    try {
        if (typeof Html5Qrcode === 'undefined') {
            throw new Error("Scanner library loading");
        }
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
            if (!cleanId.startsWith('zap-') || cleanId === myPeerId) return;
            stopScanQR();
            localStorage.setItem('zap_paired', 'true');
            localStorage.setItem('zap_partner_id', cleanId);
            showChatScreen();
            setStatus('Pairing instantly...', 'yellow');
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
    const modal = document.getElementById('scanner-modal');
    if (modal) modal.style.display = 'none';
    if (html5QrCode) {
        try {
            await html5QrCode.stop();
            html5QrCode.clear();
        } catch (e) {}
    }
}

/**
 * CLIPBOARD PASTE HANDLER (Ctrl+V / Paste attaches images directly into Attachment Tray)
 */
document.addEventListener('paste', (e) => {
    const chatScreen = document.getElementById('chat-screen');
    if (!chatScreen || chatScreen.style.display === 'none') return;

    const cd = e.clipboardData || window.clipboardData;
    if (!cd) return;

    const pastedFiles = [];

    if (cd.files && cd.files.length > 0) {
        for (const f of cd.files) {
            pastedFiles.push(f);
        }
    } else if (cd.items && cd.items.length > 0) {
        for (let i = 0; i < cd.items.length; i++) {
            const item = cd.items[i];
            if (item.kind === 'file') {
                const blob = item.getAsFile();
                if (blob) {
                    const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
                    const namedFile = new File([blob], `pasted_${Date.now()}_${i}.${ext}`, { type: blob.type });
                    pastedFiles.push(namedFile);
                }
            }
        }
    }

    if (pastedFiles.length > 0) {
        e.preventDefault();
        addFilesToAttachmentTray(pastedFiles);
        document.getElementById('msg-input')?.focus();
    }
});

/**
 * WHATSAPP-STYLE PENDING ATTACHMENT TRAY (Preview, Add "+", Remove "x", Send with Caption)
 */
function addFilesToAttachmentTray(files) {
    let added = 0;
    files.forEach(file => {
        if (file.size > MAX_FILE_SIZE) {
            showToast(`${file.name} exceeds 1 GB`);
            return;
        }
        pendingAttachments.push(file);
        added++;
    });

    if (added > 0) {
        renderAttachmentTray();
        showToast(`${added} attached — add text & send`);
    }
}

function removePendingAttachment(index) {
    pendingAttachments.splice(index, 1);
    renderAttachmentTray();
}

function clearPendingAttachments() {
    pendingAttachments.length = 0;
    renderAttachmentTray();
}

function renderAttachmentTray() {
    const tray = document.getElementById('attachment-tray');
    const strip = document.getElementById('attachment-preview-strip');
    const label = document.getElementById('attachment-count-label');
    if (!tray || !strip) return;

    if (pendingAttachments.length === 0) {
        tray.classList.add('hidden');
        strip.innerHTML = '';
        return;
    }

    tray.classList.remove('hidden');
    label.innerText = `${pendingAttachments.length} attached`;
    strip.innerHTML = '';

    pendingAttachments.forEach((file, idx) => {
        const card = document.createElement('div');
        card.className = 'relative w-14 h-14 rounded-xl overflow-hidden bg-slate-800 border border-white/15 shrink-0 flex items-center justify-center';

        if (file.type && file.type.startsWith('image/')) {
            const url = URL.createObjectURL(file);
            card.innerHTML = `<img src="${url}" class="w-full h-full object-cover" style="object-position: center 15%;">`;
        } else {
            const ext = (file.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
            card.innerHTML = `<span class="text-[10px] font-bold text-emerald-300">${escapeHTML(ext)}</span>`;
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/80 text-white text-[9px] flex items-center justify-center hover:bg-red-600';
        delBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        delBtn.onclick = () => removePendingAttachment(idx);

        card.appendChild(delBtn);
        strip.appendChild(card);
    });

    // "+" Add more button right inside the tray
    const addMore = document.createElement('button');
    addMore.type = 'button';
    addMore.title = 'Add more';
    addMore.className = 'w-14 h-14 rounded-xl border border-dashed border-white/30 hover:border-emerald-400 text-slate-300 hover:text-emerald-300 shrink-0 flex items-center justify-center transition';
    addMore.innerHTML = '<i class="fa-solid fa-plus text-base"></i>';
    addMore.onclick = () => document.getElementById('file-input').click();
    strip.appendChild(addMore);
}

/**
 * INIT ON PAGE LOAD
 */
window.addEventListener('DOMContentLoaded', async () => {
    syncAppHeight();
    await initDB();
    const isPaired = localStorage.getItem('zap_paired');
    const savedPeerName = localStorage.getItem('zap_peer_name');

    // Auto-join room from shareable URL (?room=zap-...) without asking for PIN
    const urlParams = new URLSearchParams(window.location.search);
    const roomFromUrl = (urlParams.get('room') || '').trim();
    if (roomFromUrl && roomFromUrl.startsWith('zap-') && roomFromUrl !== myPeerId) {
        localStorage.setItem('zap_partner_id', roomFromUrl);
        localStorage.setItem('zap_paired', 'true');
        window.history.replaceState({}, document.title, window.location.pathname);
        showChatScreen();
        await loadMessagesFromDB(roomFromUrl);
        setStatus('Joining room...', 'yellow', false);
        bootPeerNetwork(false);
        return;
    }

    const pinnedId = getPinnedPeerId();
    if (pinnedId) {
        const pinnedEntry = getConnectionHistory().find(i => i.peerId === pinnedId);
        if (pinnedEntry) {
            localStorage.setItem('zap_partner_id', pinnedEntry.peerId);
            localStorage.setItem('zap_peer_name', pinnedEntry.name);
            localStorage.setItem('zap_paired', 'true');
            if (pinnedEntry.avatar) localStorage.setItem('zap_peer_dp', pinnedEntry.avatar);
        }
    }

    if (localStorage.getItem('zap_paired') === 'true') {
        showChatScreen();
        const curName = localStorage.getItem('zap_peer_name');
        if (curName) document.getElementById('peer-name-display').innerText = curName;
        const savedPeerDP = localStorage.getItem('zap_peer_dp') || '';
        if (typeof updatePeerAvatarUI === 'function') updatePeerAvatarUI(savedPeerDP);
        await loadMessagesFromDB();
        bootPeerNetwork(false);
    }
});

window.addEventListener('beforeunload', () => {
    if (conn) conn.close();
    if (peer) peer.destroy();
});

/**
 * TEXT INPUT & UNIFIED SEND (Sends Attachments + Caption together, or Text alone)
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
    if (typeof isListening !== 'undefined' && isListening && recognition) recognition.stop();

    const input = document.getElementById('msg-input');
    const text = input.value.trim();

    // Case 1: Pending images/files are attached -> send or queue them with text as caption
    if (pendingAttachments.length > 0) {
        const filesToSend = [...pendingAttachments];
        clearPendingAttachments();

        input.value = '';
        input.style.height = 'auto';
        const replySnapshot = activeReply;
        cancelReply();

        if (conn && conn.open) conn.send({ type: 'typing', isTyping: false });
        await sendFileBatch(filesToSend, text, replySnapshot);
        return;
    }

    // Case 2: Text-only message
    if (!text) return;

    const msgObj = {
        id: Date.now() + '-' + Math.random().toString(36).substr(2, 5),
        chatId: getActivePartnerId(),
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
    } else {
        showToast("Saved to queue • Sends when online");
    }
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
            const combinedText = textMsgs.map(m => m.type === 'text' ? m.text : m.caption).join("\n");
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
 * RENDER MESSAGE BUBBLES
 */
function renderMessage(msg, animateAndScroll) {
    const container = document.getElementById('messages-container');
    if (!container) return;

    const isMe = msg.sender === 'me';
    const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const wrapper = document.createElement('div');
    wrapper.id = `msg-${msg.id}`;
    wrapper.className = `flex ${isMe ? 'justify-end' : 'justify-start'} p-0.5 transition-colors ${animateAndScroll ? 'msg-animate' : ''}`;

    const isMediaCard = (msg.type === 'album') || (msg.type === 'file' && msg.mimeType && (msg.mimeType.startsWith('image/') || msg.mimeType.startsWith('video/')));

    const bubble = document.createElement('div');
    bubble.className = `bubble-card max-w-[85%] rounded-2xl ${isMediaCard ? 'p-1.5' : 'px-3 py-2'} shadow-sm text-[14.5px] relative transition-colors ${
        isMe ? 'bubble-out-plush rounded-tr-sm' : 'bubble-in-plush rounded-tl-sm'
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

    if (msg.type === 'text') {
        bubble.innerHTML = `
            ${replyHTML}
            <p class="whitespace-pre-wrap break-words leading-snug">${linkifyHTML(msg.text)}</p>
            <div class="text-[10px] text-slate-500 text-right mt-1 flex items-center justify-end gap-1.5">
                <button type="button" onclick="quickCopyText('${msg.id}', event)" title="Quick Copy" class="text-slate-400 hover:text-indigo-700 active:scale-90 transition px-0.5">
                    <i class="fa-regular fa-copy text-[10px]"></i>
                </button>
                <span>${timeStr}</span>
                ${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
            </div>
            ${reactionHTML}
        `;
    } else if (msg.type === 'album') {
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

        const captionHTML = msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${linkifyHTML(msg.caption)}</p>` : '';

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
    } else if (msg.type === 'file') {
        const url = URL.createObjectURL(msg.blob);
        const sizeStr = formatSize(msg.fileSize);
        const isImg = msg.mimeType && msg.mimeType.startsWith('image/');
        const isVid = msg.mimeType && msg.mimeType.startsWith('video/');
        const captionHTML = msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${linkifyHTML(msg.caption)}</p>` : '';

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

function setStatus(text, color, showReconnectBtn = false) {
    const textEl = document.getElementById('status-text');
    const dot = document.getElementById('status-dot');
    const btn = document.getElementById('status-reconnect-btn');
    if (textEl) textEl.innerText = text;
    if (dot) {
        if (color === 'green') {
            dot.className = 'status-ring relative inline-flex rounded-full h-2 w-2 bg-emerald-400';
        } else if (color === 'red' || showReconnectBtn) {
            dot.className = 'relative inline-flex rounded-full h-2 w-2 bg-rose-400';
        } else {
            dot.className = 'status-ring relative inline-flex rounded-full h-2 w-2 bg-amber-400';
        }
    }
    if (btn) {
        if (showReconnectBtn) {
            btn.classList.remove('hidden');
            if (textEl) textEl.innerText = '';
        } else {
            btn.classList.add('hidden');
        }
    }
}

function toggleMenu() {
    document.getElementById('call-menu')?.classList.add('hidden');
    document.getElementById('dropdown-menu')?.classList.toggle('hidden');
}

function toggleCallMenu() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    document.getElementById('call-menu')?.classList.toggle('hidden');
}

document.addEventListener('click', (e) => {
    const menu = document.getElementById('dropdown-menu');
    if (menu && !menu.classList.contains('hidden') && !e.target.closest('.relative')) {
        menu.classList.add('hidden');
    }
    const callMenu = document.getElementById('call-menu');
    if (callMenu && !callMenu.classList.contains('hidden') && !e.target.closest('.relative')) {
        callMenu.classList.add('hidden');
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

async function clearChatOnly() {
    document.getElementById('dropdown-menu').classList.add('hidden');
    if (!confirm("Clear this device's chat?")) return;
    const activePeer = getActivePartnerId();
    messageMap.clear();
    document.getElementById('messages-container').innerHTML = '';
    if (db) {
        const tx = db.transaction("messages", "readwrite");
        const store = tx.objectStore("messages");
        const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });
        all.forEach(m => {
            if (!activePeer || m.chatId === activePeer) store.delete(m.id);
        });
        tx.oncomplete = () => cleanupOldMessages();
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

/**
 * MY PROFILE (Custom Name & Local DP synced to peer) + CONNECTION HISTORY
 */
let myAvatarData = localStorage.getItem('zap_my_dp') || '';
let tempDraftDP = '';

function updatePeerAvatarUI(dpData) {
    const img = document.getElementById('peer-avatar-img');
    const icon = document.getElementById('peer-avatar-icon');
    if (!img || !icon) return;
    if (dpData) {
        img.src = dpData;
        img.classList.remove('hidden');
        icon.classList.add('hidden');
    } else {
        img.src = '';
        img.classList.add('hidden');
        icon.classList.remove('hidden');
    }
}

function openProfileModal() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    tempDraftDP = myAvatarData;
    document.getElementById('my-profile-name-input').value = myDeviceName;
    renderDraftDPPreview();
    document.getElementById('profile-modal').classList.remove('hidden');
}

function closeProfileModal() {
    document.getElementById('profile-modal').classList.add('hidden');
}

function renderDraftDPPreview() {
    const img = document.getElementById('my-profile-dp-preview');
    const icon = document.getElementById('my-profile-dp-icon');
    if (tempDraftDP) {
        img.src = tempDraftDP;
        img.classList.remove('hidden');
        icon.classList.add('hidden');
    } else {
        img.src = '';
        img.classList.add('hidden');
        icon.classList.remove('hidden');
    }
}

function handleMyDPSelect(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        const image = new Image();
        image.onload = () => {
            // Compress to crisp 160x160 JPEG so it stores cleanly in localStorage & transfers fast over P2P
            const canvas = document.createElement('canvas');
            const size = 160;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            const minSide = Math.min(image.width, image.height);
            const sx = (image.width - minSide) / 2;
            const sy = (image.height - minSide) / 2;
            ctx.drawImage(image, sx, sy, minSide, minSide, 0, 0, size, size);
            tempDraftDP = canvas.toDataURL('image/jpeg', 0.78);
            renderDraftDPPreview();
        };
        image.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function removeMyDP() {
    tempDraftDP = '';
    renderDraftDPPreview();
}

function saveMyProfile() {
    const newName = (document.getElementById('my-profile-name-input').value || '').trim();
    if (newName) {
        myDeviceName = newName;
        try { localStorage.setItem('zap_device_name', myDeviceName); } catch (e) {}
        const labelEl = document.getElementById('my-device-label');
        if (labelEl) labelEl.innerText = myDeviceName;
    }
    myAvatarData = tempDraftDP || '';
    try {
        if (myAvatarData) localStorage.setItem('zap_my_dp', myAvatarData);
        else localStorage.removeItem('zap_my_dp');
    } catch (e) {
        showToast("DP too large, try a smaller photo");
        return;
    }

    closeProfileModal();
    showToast(`Saved as ${myDeviceName}`);

    if (conn && conn.open) {
        try {
            conn.send({ type: 'profile-update', peerId: myPeerId, deviceName: myDeviceName, avatar: myAvatarData });
        } catch (e) {}
    }
}

function getConnectionHistory() {
    try {
        return JSON.parse(localStorage.getItem('zap_conn_history') || '[]');
    } catch (e) {
        return [];
    }
}

function recordConnectionHistory(peerId, name, avatar) {
    if (!peerId) return;
    const cleanId = peerId.replace(/-r[a-z0-9]+$/, '');
    let list = getConnectionHistory().filter(item => item.peerId !== cleanId);
    list.unshift({
        peerId: cleanId,
        name: name || 'Device',
        avatar: avatar || '',
        lastSeen: Date.now()
    });
    if (list.length > 20) list = list.slice(0, 20);
    localStorage.setItem('zap_conn_history', JSON.stringify(list));
}

function openHistoryModal() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const container = document.getElementById('history-list');
    const list = getConnectionHistory();
    const activePartner = localStorage.getItem('zap_partner_id') || '';

    if (list.length === 0) {
        container.innerHTML = '<p class="text-center text-xs text-slate-400 py-8">No devices connected yet.</p>';
    } else {
        container.innerHTML = '';
        list.forEach(item => {
            const isActive = item.peerId === activePartner;
            const timeStr = new Date(item.lastSeen).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
            const row = document.createElement('div');
            row.className = `flex items-center justify-between gap-2.5 p-2.5 rounded-2xl border ${isActive ? 'bg-indigo-500/20 border-indigo-400/50' : 'bg-white/5 border-white/10'}`;
            row.innerHTML = `
                <div onclick="switchToHistoryDevice('${item.peerId}', '${escapeHTML(item.name)}')" class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer hover:opacity-85 transition" title="Open chat">
                    <div class="w-10 h-10 rounded-full overflow-hidden bg-slate-800 flex items-center justify-center text-amber-300 shrink-0 border border-white/20">
                        ${item.avatar ? `<img src="${item.avatar}" class="w-full h-full object-cover">` : '<i class="fa-solid fa-mobile-screen text-sm"></i>'}
                    </div>
                    <div class="min-w-0">
                        <div class="text-sm font-semibold truncate flex items-center gap-1.5">
                            <span>${escapeHTML(item.name)}</span>
                            ${isActive ? '<span class="text-[9px] bg-emerald-500 text-white px-1.5 py-0.5 rounded-full">Active</span>' : ''}
                        </div>
                        <div class="text-[10px] text-slate-400 truncate">${timeStr}</div>
                    </div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                    <button type="button" onclick="togglePinDevice('${item.peerId}')" title="Pin to Homepage" class="w-7 h-7 rounded-lg ${getPinnedPeerId() === item.peerId ? 'bg-amber-400 text-slate-950' : 'bg-white/10 text-slate-300 hover:bg-white/20'} flex items-center justify-center text-xs">
                        <i class="fa-solid fa-thumbtack"></i>
                    </button>
                    ${!isActive ? `<button type="button" onclick="switchToHistoryDevice('${item.peerId}', '${escapeHTML(item.name)}')" class="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-semibold">Open</button>` : ''}
                    <button type="button" onclick="removeHistoryDevice('${item.peerId}')" class="w-7 h-7 rounded-lg bg-red-500/20 hover:bg-red-500/40 text-red-300 flex items-center justify-center text-xs">
                        <i class="fa-solid fa-trash"></i>
                    </button>
                </div>
            `;
            container.appendChild(row);
        });
    }
    document.getElementById('history-modal').classList.remove('hidden');
}

function closeHistoryModal() {
    document.getElementById('history-modal').classList.add('hidden');
}

async function switchToHistoryDevice(peerId, name) {
    localStorage.setItem('zap_partner_id', peerId);
    localStorage.setItem('zap_peer_name', name);
    localStorage.setItem('zap_paired', 'true');
    const histEntry = getConnectionHistory().find(i => i.peerId === peerId);
    if (histEntry && histEntry.avatar) {
        localStorage.setItem('zap_peer_dp', histEntry.avatar);
        if (typeof updatePeerAvatarUI === 'function') updatePeerAvatarUI(histEntry.avatar);
    } else {
        localStorage.removeItem('zap_peer_dp');
        if (typeof updatePeerAvatarUI === 'function') updatePeerAvatarUI('');
    }
    document.getElementById('peer-name-display').innerText = name;
    closeHistoryModal();
    await loadMessagesFromDB(peerId);
    showToast(`Switched to ${name}`);
    bootPeerNetwork(false);
}

function removeHistoryDevice(peerId) {
    if (!confirm("Remove this device from your connection list?")) return;
    const updated = getConnectionHistory().filter(i => i.peerId !== peerId);
    localStorage.setItem('zap_conn_history', JSON.stringify(updated));
    openHistoryModal();
}

/**
 * CLICKABLE LINKS, QUICK COPY, NEW CONNECTION & PINNED HOMEPAGE CHAT
 */
function linkifyHTML(rawText) {
    const escaped = escapeHTML(rawText);
    const urlRegex = /((https?:\/\/|www\.)[^\s<]+)/gi;
    return escaped.replace(urlRegex, (match) => {
        const href = match.toLowerCase().startsWith('http') ? match : 'https://' + match;
        return `<a href="${href}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" class="chat-link">${match}</a>`;
    });
}

async function quickCopyText(msgId, event) {
    if (event) event.stopPropagation();
    const msg = messageMap.get(msgId);
    if (!msg) return;
    const text = msg.type === 'text' ? msg.text : (msg.caption || '');
    if (!text) return;
    try {
        await navigator.clipboard.writeText(text);
        showToast("Copied!");
    } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast("Copied!");
    }
}

function startNewConnection() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const goBtn = document.getElementById('go-to-chatroom-btn');
    const goLabel = document.getElementById('go-to-chatroom-label');
    const activePartner = localStorage.getItem('zap_partner_id');
    const activeName = localStorage.getItem('zap_peer_name') || 'chatroom';

    if (goBtn) {
        if (localStorage.getItem('zap_paired') === 'true' && activePartner) {
            goBtn.classList.remove('hidden');
            if (goLabel) goLabel.innerText = `Go to your chatroom (${activeName})`;
        } else {
            goBtn.classList.add('hidden');
        }
    }
    document.getElementById('chat-screen').style.display = 'none';
    document.getElementById('home-screen').style.display = 'flex';
}

function goToActiveChatroom() {
    showChatScreen();
}

async function deleteCurrentChat() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const activePeer = getActivePartnerId();
    const peerName = document.getElementById('peer-name-display')?.innerText || 'this chat';
    if (!confirm(`Permanently delete "${peerName}" and all its messages?`)) return;

    // 1. Delete messages for this device from IndexedDB
    if (db && activePeer) {
        const tx = db.transaction("messages", "readwrite");
        const store = tx.objectStore("messages");
        const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });
        all.forEach(m => {
            if (m.chatId === activePeer) store.delete(m.id);
        });
    }

    // 2. Remove from Connection History & clear pin if it was pinned
    if (activePeer) {
        const updated = getConnectionHistory().filter(i => i.peerId !== activePeer);
        localStorage.setItem('zap_conn_history', JSON.stringify(updated));
        if (getPinnedPeerId() === activePeer) {
            localStorage.removeItem('zap_pinned_peer_id');
        }
    }

    // 3. Close active connection & reset current chat UI
    if (conn) {
        try { conn.close(); } catch (e) {}
        conn = null;
    }
    messageMap.clear();
    const msgContainer = document.getElementById('messages-container');
    if (msgContainer) msgContainer.innerHTML = '';

    localStorage.removeItem('zap_partner_id');
    localStorage.removeItem('zap_peer_name');
    localStorage.removeItem('zap_peer_dp');
    localStorage.removeItem('zap_paired');

    showToast('Chat deleted');
    startNewConnection();
}

function getPinnedPeerId() {
    return localStorage.getItem('zap_pinned_peer_id') || '';
}

function togglePinDevice(peerId) {
    const current = getPinnedPeerId();
    if (current === peerId) {
        localStorage.removeItem('zap_pinned_peer_id');
        showToast("Chat unpinned");
    } else {
        localStorage.setItem('zap_pinned_peer_id', peerId);
        showToast("Pinned as homepage chat");
    }
    openHistoryModal();
}

function openCameraOrGallery() {
    // Shows quick WhatsApp-style Gallery + Camera choice right above the input bar
    const sheet = document.getElementById('media-picker-sheet');
    if (sheet) sheet.classList.remove('hidden');
}

function closeCameraOrGallery() {
    const sheet = document.getElementById('media-picker-sheet');
    if (sheet) sheet.classList.add('hidden');
}

function pickFromGallery() {
    closeCameraOrGallery();
    document.getElementById('gallery-input')?.click();
}

function pickFromCamera() {
    closeCameraOrGallery();
    document.getElementById('camera-input')?.click();
}

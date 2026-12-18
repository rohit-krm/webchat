/**
 * app.js — Clean URL Router, Room Settings (1-to-1 / Group Max 10),
 *          One-Time File Drop, QR/Share, Profile & Multi-Select UI Controller
 */
const selectedIds = new Set();
const pendingAttachments = [];
let activeReply = null;
let contextTargetId = null;
let typingTimeout = null;
let deferredPrompt = null;
let html5QrCode = null;
let isDropModeActive = false;
let dropParams = null;

function generateUniqueDeviceId() {
    if (window.crypto?.randomUUID) {
        return 'zap-' + window.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    }
    return 'zap-' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
}

let myDeviceName = (localStorage.getItem('zap_device_name') || '').trim();

function syncHomeName(val) {
    myDeviceName = String(val || '').trim();
    if (myDeviceName) localStorage.setItem('zap_device_name', myDeviceName);
}

function ensureUserName() {
    const homeInput = document.getElementById('home-name-input');
    const candidate = (homeInput?.value || myDeviceName || '').trim();
    if (!candidate) {
        showToast('Please enter your name first');
        homeInput?.focus();
        return false;
    }
    myDeviceName = candidate;
    localStorage.setItem('zap_device_name', myDeviceName);
    return true;
}
let myAvatarData = localStorage.getItem('zap_my_dp') || '';
let tempDraftDP = '';

let myPeerId = (localStorage.getItem('zap_my_peer_id') || '').trim();
if (!myPeerId || myPeerId.length < 10) {
    myPeerId = generateUniqueDeviceId();
    localStorage.setItem('zap_my_peer_id', myPeerId);
}

const homeNameEl = document.getElementById('home-name-input');
if (homeNameEl && myDeviceName) homeNameEl.value = myDeviceName;

let toastTimer = null;
function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.innerText = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function setAppRoute(path) {
    try {
        if (window.location.pathname + window.location.search !== path) {
            window.history.pushState({}, '', path);
        }
    } catch (e) {}
}

function syncAppHeight() {
    const shell = document.getElementById('app-shell');
    if (!shell) return;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    shell.style.height = `${vh}px`;
    window.scrollTo(0, 0);
    const c = document.getElementById('messages-container');
    if (c) c.scrollTop = c.scrollHeight;
}
window.addEventListener('resize', syncAppHeight);
window.addEventListener('orientationchange', () => setTimeout(syncAppHeight, 100));
if (window.visualViewport) window.visualViewport.addEventListener('resize', syncAppHeight);

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    document.getElementById('install-btn')?.classList.remove('hidden');
    document.getElementById('menu-install-btn')?.classList.remove('hidden');
});
async function installPWA() {
    if (!deferredPrompt) { showToast("Browser menu (⋮) -> Install app"); return; }
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
        document.getElementById('install-btn')?.classList.add('hidden');
        document.getElementById('menu-install-btn')?.classList.add('hidden');
    }
    deferredPrompt = null;
}

// ==============================================================================
// ROOM CREATION, SECRET PIN & URL SHARING
// ==============================================================================
function getCurrentRoomToken() {
    let token = localStorage.getItem('zap_room_token') || '';
    if (!token) {
        token = Math.random().toString(36).substring(2, 8);
        localStorage.setItem('zap_room_token', token);
    }
    return token;
}

function buildRoomShareUrl() {
    const token = getCurrentRoomToken();
    return `${window.location.origin}/room/${encodeURIComponent(myPeerId)}?code=${token}&mode=${roomMode}`;
}

async function copyRoomShareUrl() {
    const url = buildRoomShareUrl();
    try { await navigator.clipboard.writeText(url); showToast('Room link copied!'); }
    catch (e) { fallbackCopy(url, 'Room link copied!'); }
}

async function shareRoomShareUrl() {
    const url = buildRoomShareUrl();
    if (navigator.share) {
        try { await navigator.share({ title: 'Join my Zap room', url }); return; } catch (e) {}
    }
    copyRoomShareUrl();
}

function fallbackCopy(text, toastMsg) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(toastMsg);
}

function proceedCreateRoom() {
    const selectedMode = document.getElementById('home-room-mode')?.value || '1to1';
    roomMode = selectedMode;
    localStorage.setItem('zap_room_mode', roomMode);
    localStorage.setItem('zap_room_token', Math.random().toString(36).substring(2, 8));
    localStorage.setItem('zap_paired', 'true');
    localStorage.setItem('zap_is_host', 'true');
    setAppRoute(`/room/${encodeURIComponent(myPeerId)}?mode=${roomMode}`);
    showChatScreen();
    updateRoomHeaderStatus();
    openQRModal();
    bootPeerNetwork(false);
}

function startCreateRoom() {
    if (!ensureUserName()) return;
    if (localStorage.getItem('zap_pin_verified') === 'true') { proceedCreateRoom(); return; }
    document.getElementById('pin-error-msg')?.classList.add('hidden');
    const inp = document.getElementById('secret-pin-input');
    if (inp) inp.value = '';
    document.getElementById('pin-modal')?.classList.remove('hidden');
    setTimeout(() => inp?.focus(), 80);
}

function closePinModal() { document.getElementById('pin-modal')?.classList.add('hidden'); }

async function submitRoomPin() {
    const pin = (document.getElementById('secret-pin-input')?.value || '').trim();
    const errEl = document.getElementById('pin-error-msg');
    const btn = document.getElementById('pin-submit-btn');
    if (!pin) { errEl.innerText = 'Enter PIN'; errEl.classList.remove('hidden'); return; }
    btn.disabled = true; btn.innerText = '...'; errEl.classList.add('hidden');
    try {
        const res = await fetch('/api/verify-pin', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
            localStorage.setItem('zap_pin_verified', 'true');
            closePinModal();
            showToast('Unlocked!');
            proceedCreateRoom();
        } else {
            errEl.innerText = data.error || 'Incorrect PIN';
            errEl.classList.remove('hidden');
        }
    } catch (e) {
        errEl.innerText = 'Network error. Try again.';
        errEl.classList.remove('hidden');
    } finally {
        btn.disabled = false; btn.innerText = 'Unlock';
    }
}

// ==============================================================================
// ROOM SETTINGS (Switch 1-to-1 <-> Group Max 10 + Create One-Time Drop Link)
// ==============================================================================
function openRoomSettingsModal() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const sel = document.getElementById('settings-room-mode');
    if (sel) sel.value = roomMode;
    document.getElementById('drop-link-result')?.classList.add('hidden');
    document.getElementById('room-settings-modal')?.classList.remove('hidden');
}

function closeRoomSettingsModal() {
    document.getElementById('room-settings-modal')?.classList.add('hidden');
}

function saveRoomModeSetting() {
    const sel = document.getElementById('settings-room-mode');
    if (!sel) return;
    roomMode = sel.value;
    localStorage.setItem('zap_room_mode', roomMode);
    updateRoomHeaderStatus();
    showToast(roomMode === 'group' ? 'Group Mode active (Max 10, 10 MB files)' : '1-to-1 Mode active (1 GB files)');
}

function generateOneTimeDropLink() {
    const mins = Number(document.getElementById('drop-expiry-select')?.value || 15);
    const maxMB = Number(document.getElementById('drop-size-select')?.value || 10);
    const token = Math.random().toString(36).substring(2, 10);
    const exp = Date.now() + mins * 60 * 1000;
    const dropUrl = `${window.location.origin}/drop/${encodeURIComponent(myPeerId)}?t=${token}&exp=${exp}&max=${maxMB}`;

    const out = document.getElementById('drop-link-input');
    if (out) out.value = dropUrl;
    document.getElementById('drop-link-result')?.classList.remove('hidden');
    navigator.clipboard?.writeText(dropUrl).then(() => showToast('One-time drop link copied!')).catch(() => {});
}

function copyDropLinkInput() {
    const val = document.getElementById('drop-link-input')?.value;
    if (val) navigator.clipboard?.writeText(val).then(() => showToast('Drop link copied!')).catch(() => fallbackCopy(val, 'Drop link copied!'));
}

// ==============================================================================
// ANONYMOUS ONE-TIME FILE DROP PAGE (/drop/:hostId)
// ==============================================================================
function enterDropUploadMode(hostId, token, exp, maxMB) {
    isDropModeActive = true;
    dropParams = { hostId, token, exp, maxMB };
    document.getElementById('home-screen').style.display = 'none';
    document.getElementById('chat-screen').style.display = 'none';
    document.getElementById('drop-page').classList.remove('hidden');
    document.getElementById('drop-max-label').innerText = `Max ${maxMB} MB • One-time secure upload`;

    const tick = () => {
        const left = Math.max(0, Math.floor((exp - Date.now()) / 1000));
        if (left <= 0) {
            document.getElementById('drop-timer-label').innerText = 'Expired';
            document.getElementById('drop-send-btn').disabled = true;
            return;
        }
        const m = String(Math.floor(left / 60)).padStart(2, '0');
        const s = String(left % 60).padStart(2, '0');
        document.getElementById('drop-timer-label').innerText = `Expires in ${m}:${s}`;
    };
    tick();
    setInterval(tick, 1000);
    bootPeerNetwork(false);
}

let activeDropConn = null;
function connectForFileDrop() {
    if (!peer || !dropParams) return;
    document.getElementById('drop-status-text').innerText = 'Connecting to room host...';
    activeDropConn = peer.connect(dropParams.hostId, {
        reliable: true,
        metadata: { purpose: 'file-drop', token: dropParams.token, exp: dropParams.exp, maxMB: dropParams.maxMB }
    });
    activeDropConn.on('open', () => {
        document.getElementById('drop-status-text').innerText = 'Ready to send securely';
        document.getElementById('drop-send-btn').disabled = false;
    });
    activeDropConn.on('data', (data) => {
        if (data.type === 'drop-error') {
            document.getElementById('drop-status-text').innerText = data.error;
            document.getElementById('drop-send-btn').disabled = true;
        } else if (data.type === 'drop-done') {
            document.getElementById('drop-status-text').innerText = 'File delivered! Link is now closed.';
            document.getElementById('drop-send-btn').disabled = true;
            showToast('Sent successfully!');
        }
    });
}

async function submitDropFile() {
    const file = document.getElementById('drop-file-input')?.files?.[0];
    if (!file || !activeDropConn?.open) { showToast('Select a file first'); return; }
    if (file.size > dropParams.maxMB * 1024 * 1024) { showToast(`File exceeds ${dropParams.maxMB} MB`); return; }

    const senderName = (document.getElementById('drop-sender-name')?.value || '').trim() || 'Guest';
    const note = (document.getElementById('drop-note-input')?.value || '').trim();
    document.getElementById('drop-send-btn').disabled = true;
    document.getElementById('drop-status-text').innerText = 'Sending...';

    activeDropConn.send({ type: 'drop-start', name: file.name, fileSize: file.size, mimeType: file.type, senderName, note });
    let offset = 0;
    while (offset < file.size) {
        const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
        activeDropConn.send({ type: 'drop-chunk', chunk: buffer });
        offset += buffer.byteLength;
    }
    activeDropConn.send({ type: 'drop-end' });
}

// ==============================================================================
// QR GENERATOR & SCANNER
// ==============================================================================
function generateQR(text) {
    const qrBox = document.getElementById('qrcode-container');
    if (!qrBox) return;
    const payload = (text || myPeerId || '').trim();
    qrBox.innerHTML = '';
    if (typeof window.QRCode !== 'undefined') {
        try {
            const temp = document.createElement('div');
            new window.QRCode(temp, { text: payload, width: 200, height: 200, colorDark: "#000000", colorLight: "#ffffff", correctLevel: window.QRCode.CorrectLevel.M });
            const canvas = temp.querySelector('canvas');
            if (canvas) {
                const img = document.createElement('img');
                img.src = canvas.toDataURL('image/png');
                img.width = 200; img.height = 200;
                qrBox.appendChild(img);
                return;
            }
        } catch (e) {}
    }
    const img = document.createElement('img');
    img.width = 200; img.height = 200;
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=4&data=${encodeURIComponent(payload)}`;
    qrBox.appendChild(img);
}

function openQRModal() {
    generateQR(myPeerId);
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const dialog = document.getElementById('qr-dialog');
    if (dialog) { dialog.classList.remove('hidden'); dialog.style.display = 'flex'; }
}

function closeQRModal() {
    const dialog = document.getElementById('qr-dialog');
    if (dialog) { dialog.style.display = 'none'; dialog.classList.add('hidden'); }
}

async function startScanQR() {
    if (!ensureUserName()) return;
    const modal = document.getElementById('scanner-modal');
    const statusEl = document.getElementById('scanner-status');
    modal.style.display = 'flex'; statusEl.innerText = 'Starting camera...';
    try {
        if (typeof Html5Qrcode === 'undefined') throw new Error("Scanner loading");
        if (html5QrCode) { try { await html5QrCode.stop(); } catch (e) {} html5QrCode.clear(); }
        html5QrCode = new Html5Qrcode("qr-reader", { formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE], verbose: false });
        const onSuccess = (decoded) => {
            const cleanId = decoded.trim();
            if (!cleanId.startsWith('zap-') || cleanId === myPeerId) return;
            stopScanQR();
            localStorage.setItem('zap_paired', 'true');
            localStorage.setItem('zap_partner_id', cleanId);
            setAppRoute(`/room/${encodeURIComponent(cleanId)}`);
            showChatScreen();
            loadMessagesFromDB(cleanId);
            setStatus('Pairing...', 'yellow', false);
            bootPeerNetwork(false);
        };
        const cfg = { fps: 15, qrbox: (w, h) => ({ width: Math.max(180, Math.floor(Math.min(w, h) * 0.72)), height: Math.max(180, Math.floor(Math.min(w, h) * 0.72)) }) };
        try { await html5QrCode.start({ facingMode: "environment" }, cfg, onSuccess, () => {}); }
        catch (e) {
            const cams = await Html5Qrcode.getCameras();
            if (!cams?.length) throw new Error("No camera");
            await html5QrCode.start((cams.find(c => /back|rear|env/i.test(c.label)) || cams[cams.length - 1]).id, cfg, onSuccess, () => {});
        }
        statusEl.innerText = '';
    } catch (e) { showToast("Camera permission denied"); stopScanQR(); }
}

async function stopScanQR() {
    document.getElementById('scanner-modal').style.display = 'none';
    if (html5QrCode) { try { await html5QrCode.stop(); html5QrCode.clear(); } catch (e) {} }
}

// ==============================================================================
// CLIPBOARD PASTE & ATTACHMENT TRAY
// ==============================================================================
document.addEventListener('paste', (e) => {
    if (document.getElementById('chat-screen')?.style.display === 'none') return;
    const cd = e.clipboardData || window.clipboardData;
    if (!cd) return;
    const pasted = [];
    if (cd.files?.length) for (const f of cd.files) pasted.push(f);
    else if (cd.items?.length) {
        for (let i = 0; i < cd.items.length; i++) {
            if (cd.items[i].kind === 'file') {
                const blob = cd.items[i].getAsFile();
                if (blob) pasted.push(new File([blob], `pasted_${Date.now()}_${i}.${(blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: blob.type }));
            }
        }
    }
    if (pasted.length) { e.preventDefault(); addFilesToAttachmentTray(pasted); document.getElementById('msg-input')?.focus(); }
});

function addFilesToAttachmentTray(files) {
    const limit = getActiveMaxFileSize();
    let added = 0;
    files.forEach(f => {
        if (f.size > limit) { showToast(`${f.name}: Max ${formatSize(limit)}`); return; }
        pendingAttachments.push(f); added++;
    });
    if (added) { renderAttachmentTray(); showToast(`${added} attached`); }
}

function removePendingAttachment(i) { pendingAttachments.splice(i, 1); renderAttachmentTray(); }
function clearPendingAttachments() { pendingAttachments.length = 0; renderAttachmentTray(); }

function renderAttachmentTray() {
    const tray = document.getElementById('attachment-tray'), strip = document.getElementById('attachment-preview-strip');
    if (!tray || !strip) return;
    if (!pendingAttachments.length) { tray.classList.add('hidden'); strip.innerHTML = ''; return; }
    tray.classList.remove('hidden');
    document.getElementById('attachment-count-label').innerText = `${pendingAttachments.length} attached`;
    strip.innerHTML = '';
    pendingAttachments.forEach((f, idx) => {
        const card = document.createElement('div');
        card.className = 'relative w-14 h-14 rounded-xl overflow-hidden bg-slate-800 border border-white/15 shrink-0 flex items-center justify-center';
        card.innerHTML = f.type?.startsWith('image/')
            ? `<img src="${URL.createObjectURL(f)}" class="w-full h-full object-cover" style="object-position:center 15%">`
            : `<span class="text-[10px] font-bold text-emerald-300">${escapeHTML((f.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4))}</span>`;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/80 text-white text-[9px] flex items-center justify-center hover:bg-rose-600';
        del.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        del.onclick = () => removePendingAttachment(idx);
        card.appendChild(del); strip.appendChild(card);
    });
}

// ==============================================================================
// CAMERA / GALLERY QUICK PICKER
// ==============================================================================
function openCameraOrGallery() { document.getElementById('media-picker-sheet')?.classList.remove('hidden'); }
function closeCameraOrGallery() { document.getElementById('media-picker-sheet')?.classList.add('hidden'); }
function pickFromGallery() { closeCameraOrGallery(); document.getElementById('gallery-input')?.click(); }
function pickFromCamera() { closeCameraOrGallery(); document.getElementById('camera-input')?.click(); }

// ==============================================================================
// PROFILE, HISTORY PAGE, PIN & DELETE CHAT
// ==============================================================================
function updatePeerAvatarUI(dp) {
    const img = document.getElementById('peer-avatar-img'), icon = document.getElementById('peer-avatar-icon');
    if (!img || !icon) return;
    if (dp) { img.src = dp; img.classList.remove('hidden'); icon.classList.add('hidden'); }
    else { img.src = ''; img.classList.add('hidden'); icon.classList.remove('hidden'); }
}

function openProfileModal() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    tempDraftDP = myAvatarData;
    document.getElementById('my-profile-name-input').value = myDeviceName;
    const img = document.getElementById('my-profile-dp-preview'), icon = document.getElementById('my-profile-dp-icon');
    if (tempDraftDP) { img.src = tempDraftDP; img.classList.remove('hidden'); icon.classList.add('hidden'); }
    else { img.src = ''; img.classList.add('hidden'); icon.classList.remove('hidden'); }
    document.getElementById('profile-modal').classList.remove('hidden');
}
function closeProfileModal() { document.getElementById('profile-modal').classList.add('hidden'); }

function handleMyDPSelect(event) {
    const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        const im = new Image();
        im.onload = () => {
            const c = document.createElement('canvas'); c.width = 160; c.height = 160;
            const s = Math.min(im.width, im.height);
            c.getContext('2d').drawImage(im, (im.width - s) / 2, (im.height - s) / 2, s, s, 0, 0, 160, 160);
            tempDraftDP = c.toDataURL('image/jpeg', 0.78);
            const img = document.getElementById('my-profile-dp-preview'), icon = document.getElementById('my-profile-dp-icon');
            img.src = tempDraftDP; img.classList.remove('hidden'); icon.classList.add('hidden');
        };
        im.src = e.target.result;
    };
    reader.readAsDataURL(file);
}
function removeMyDP() {
    tempDraftDP = '';
    document.getElementById('my-profile-dp-preview').classList.add('hidden');
    document.getElementById('my-profile-dp-icon').classList.remove('hidden');
}
function saveMyProfile() {
    const n = (document.getElementById('my-profile-name-input').value || '').trim();
    if (n) { myDeviceName = n; localStorage.setItem('zap_device_name', n); if (labelEl) labelEl.innerText = n; }
    myAvatarData = tempDraftDP || '';
    try { if (myAvatarData) localStorage.setItem('zap_my_dp', myAvatarData); else localStorage.removeItem('zap_my_dp'); }
    catch (e) { showToast("DP too large"); return; }
    closeProfileModal();
    showToast(`Saved as ${myDeviceName}`);
    broadcastPacket({ type: 'profile-update', peerId: myPeerId, deviceName: myDeviceName, avatar: myAvatarData });
}

function getConnectionHistory() { try { return JSON.parse(localStorage.getItem('zap_conn_history') || '[]'); } catch (e) { return []; } }
function recordConnectionHistory(peerId, name, avatar) {
    if (!peerId) return;
    const cleanId = peerId.replace(/-r[a-z0-9]+$/, '');
    let list = getConnectionHistory().filter(i => i.peerId !== cleanId);
    list.unshift({ peerId: cleanId, name: name || 'Device', avatar: avatar || '', lastSeen: Date.now() });
    localStorage.setItem('zap_conn_history', JSON.stringify(list.slice(0, 20)));
}
function getPinnedPeerId() { return localStorage.getItem('zap_pinned_peer_id') || ''; }
function togglePinDevice(peerId) {
    if (getPinnedPeerId() === peerId) { localStorage.removeItem('zap_pinned_peer_id'); showToast("Unpinned"); }
    else { localStorage.setItem('zap_pinned_peer_id', peerId); showToast("Pinned to homepage"); }
    openHistoryModal();
}

function openHistoryModal() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    setAppRoute('/chats');
    const c = document.getElementById('history-list'), list = getConnectionHistory(), active = localStorage.getItem('zap_partner_id') || '';
    c.innerHTML = list.length ? '' : '<p class="text-center text-xs text-slate-400 py-12">No devices connected yet.</p>';
    list.forEach(item => {
        const isActive = item.peerId === active;
        const row = document.createElement('div');
        row.className = `flex items-center justify-between gap-2.5 p-3 rounded-2xl border ${isActive ? 'bg-emerald-500/15 border-emerald-400/40' : 'bg-slate-800/70 border-slate-700/60'}`;
        row.innerHTML = `
            <div onclick="switchToHistoryDevice('${item.peerId}', '${escapeHTML(item.name)}')" class="flex items-center gap-3 min-w-0 flex-1 cursor-pointer hover:opacity-85">
                <div class="w-10 h-10 rounded-full overflow-hidden bg-slate-900 flex items-center justify-center text-emerald-300 shrink-0 border border-white/15">
                    ${item.avatar ? `<img src="${item.avatar}" class="w-full h-full object-cover">` : '<i class="fa-solid fa-mobile-screen text-sm"></i>'}
                </div>
                <div class="min-w-0">
                    <div class="text-sm font-semibold truncate flex items-center gap-1.5">
                        <span>${escapeHTML(item.name)}</span>
                        ${isActive ? '<span class="text-[9px] bg-emerald-500 text-white px-1.5 py-0.5 rounded-full">Active</span>' : ''}
                    </div>
                    <div class="text-[11px] text-slate-400">${new Date(item.lastSeen).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
                </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
                <button type="button" onclick="togglePinDevice('${item.peerId}')" title="Pin" class="w-8 h-8 rounded-lg ${getPinnedPeerId() === item.peerId ? 'bg-amber-400 text-slate-950' : 'bg-white/10 text-slate-300'} flex items-center justify-center text-xs"><i class="fa-solid fa-thumbtack"></i></button>
                <button type="button" onclick="removeHistoryDevice('${item.peerId}')" title="Delete" class="w-8 h-8 rounded-lg bg-rose-500/20 text-rose-300 flex items-center justify-center text-xs"><i class="fa-solid fa-trash"></i></button>
            </div>`;
        c.appendChild(row);
    });
    document.getElementById('history-modal').classList.remove('hidden');
}
function closeHistoryModal() {
    document.getElementById('history-modal').classList.add('hidden');
    if (localStorage.getItem('zap_paired') === 'true') setAppRoute(`/room/${encodeURIComponent(getActivePartnerId() || myPeerId)}`);
    else setAppRoute('/');
}
async function switchToHistoryDevice(peerId, name) {
    localStorage.setItem('zap_partner_id', peerId);
    localStorage.setItem('zap_peer_name', name);
    localStorage.setItem('zap_paired', 'true');
    const h = getConnectionHistory().find(i => i.peerId === peerId);
    updatePeerAvatarUI(h?.avatar || '');
    if (h?.avatar) localStorage.setItem('zap_peer_dp', h.avatar); else localStorage.removeItem('zap_peer_dp');
    document.getElementById('peer-name-display').innerText = name;
    document.getElementById('history-modal').classList.add('hidden');
    setAppRoute(`/room/${encodeURIComponent(peerId)}`);
    await loadMessagesFromDB(peerId);
    bootPeerNetwork(false);
}
function removeHistoryDevice(peerId) {
    if (!confirm("Remove this device from your list?")) return;
    localStorage.setItem('zap_conn_history', JSON.stringify(getConnectionHistory().filter(i => i.peerId !== peerId)));
    openHistoryModal();
}

function startNewConnection() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    setAppRoute('/');
    const goBtn = document.getElementById('go-to-chatroom-btn');
    const activePartner = localStorage.getItem('zap_partner_id');
    if (goBtn) {
        if (localStorage.getItem('zap_paired') === 'true' && activePartner) {
            goBtn.classList.remove('hidden');
            document.getElementById('go-to-chatroom-label').innerText = `Go to your chatroom (${localStorage.getItem('zap_peer_name') || 'Chat'})`;
        } else goBtn.classList.add('hidden');
    }
    document.getElementById('chat-screen').style.display = 'none';
    document.getElementById('home-screen').style.display = 'flex';
}
function goToActiveChatroom() { showChatScreen(); setAppRoute(`/room/${encodeURIComponent(getActivePartnerId() || myPeerId)}`); }

async function clearChatOnly() {
    document.getElementById('dropdown-menu').classList.add('hidden');
    if (!confirm("Clear all messages in this chat?")) return;
    const activePeer = getActivePartnerId();
    messageMap.clear();
    document.getElementById('messages-container').innerHTML = '';
    if (db) {
        const tx = db.transaction("messages", "readwrite"), store = tx.objectStore("messages");
        const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });
        all.forEach(m => { if (!activePeer || m.chatId === activePeer) store.delete(m.id); });
        tx.oncomplete = () => cleanupOldMessages();
    }
}

async function deleteCurrentChat() {
    document.getElementById('dropdown-menu')?.classList.add('hidden');
    const activePeer = getActivePartnerId();
    if (!confirm(`Permanently delete "${document.getElementById('peer-name-display')?.innerText || 'this chat'}" and all its messages?`)) return;
    if (db && activePeer) {
        const tx = db.transaction("messages", "readwrite"), store = tx.objectStore("messages");
        const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });
        all.forEach(m => { if (m.chatId === activePeer) store.delete(m.id); });
    }
    if (activePeer) {
        localStorage.setItem('zap_conn_history', JSON.stringify(getConnectionHistory().filter(i => i.peerId !== activePeer)));
        if (getPinnedPeerId() === activePeer) localStorage.removeItem('zap_pinned_peer_id');
    }
    if (conn) { try { conn.close(); } catch (e) {} conn = null; }
    peersMap.clear(); messageMap.clear();
    document.getElementById('messages-container').innerHTML = '';
    ['zap_partner_id', 'zap_peer_name', 'zap_peer_dp', 'zap_paired'].forEach(k => localStorage.removeItem(k));
    showToast('Chat deleted');
    startNewConnection();
}

// ==============================================================================
// TEXT INPUT, SEND, LINKS, QUICK COPY & MULTI-SELECT
// ==============================================================================
function autoResizeTextarea(el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 96) + 'px'; }
let lastTypingSent = 0;
function selectMentionAI() {
    const inp = document.getElementById('msg-input');
    if (!inp) return;
    inp.value = inp.value.replace(/@[a-zA-Z]*$/, '@ai ');
    if (!/^@ai\s/i.test(inp.value)) inp.value = '@ai ';
    document.getElementById('mention-popup')?.classList.add('hidden');
    inp.focus();
    autoResizeTextarea(inp);
}

function handleInputTyping(el) {
    autoResizeTextarea(el);
    const showMention = /(^|\s)@[a-zA-Z]{0,2}$/.test(el.value);
    document.getElementById('mention-popup')?.classList.toggle('hidden', !showMention);
    if (!conn?.open) return;
    const now = Date.now();
    if (now - lastTypingSent > 1500) {
        lastTypingSent = now;
        broadcastPacket({ type: 'typing', isTyping: true, name: myDeviceName });
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => broadcastPacket({ type: 'typing', isTyping: false }), 2000);
    }
}

async function sendText() {
    if (typeof isListening !== 'undefined' && isListening && recognition) recognition.stop();
    const input = document.getElementById('msg-input');
    const text = input.value.trim();

    if (pendingAttachments.length > 0) {
        const files = [...pendingAttachments];
        clearPendingAttachments();
        input.value = ''; input.style.height = 'auto';
        const rep = activeReply; cancelReply();
        broadcastPacket({ type: 'typing', isTyping: false });
        await sendFileBatch(files, text, rep);
        return;
    }
    if (!text) return;
    const msgObj = {
        id: Date.now() + '-' + Math.random().toString(36).substr(2, 5),
        chatId: getActivePartnerId(), sender: 'me', type: 'text', text,
        replyTo: activeReply, delivered: false, timestamp: Date.now(), size: text.length * 2
    };
    input.value = ''; input.style.height = 'auto'; document.getElementById('mention-popup')?.classList.add('hidden'); input.focus(); cancelReply();
    messageMap.set(msgObj.id, msgObj);
    renderMessage(msgObj, true);
    await saveMessageToDB(msgObj);
    if (getConnectedCount() > 0) {
        broadcastPacket({ type: 'text', id: msgObj.id, senderName: myDeviceName, text, replyTo: msgObj.replyTo, timestamp: msgObj.timestamp });
    } else showToast("Saved to queue • Sends when online");
    handleAIPromptIfTriggered(text);
}

function linkifyHTML(raw) {
    return escapeHTML(raw).replace(/((https?:\/\/|www\.)[^\s<]+)/gi, (m) => {
        const href = m.toLowerCase().startsWith('http') ? m : 'https://' + m;
        return `<a href="${href}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" class="chat-link">${m}</a>`;
    });
}
async function quickCopyText(msgId, e) {
    e?.stopPropagation();
    const m = messageMap.get(msgId);
    const t = m?.type === 'text' ? m.text : (m?.caption || '');
    if (!t) return;
    try { await navigator.clipboard.writeText(t); showToast("Copied!"); } catch (err) { fallbackCopy(t, "Copied!"); }
}

function attachInteractionHandlers(el, msgId) {
    let pt = null, moved = false;
    const start = (e) => {
        if (e.target.closest('a, button, video') || (e.button && e.button !== 0)) return;
        moved = false;
        pt = setTimeout(() => { if (!moved) { navigator.vibrate?.(25); toggleSelectMessage(msgId); } }, 420);
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchend', () => clearTimeout(pt));
    el.addEventListener('touchmove', () => { moved = true; clearTimeout(pt); }, { passive: true });
    el.addEventListener('mousedown', start);
    el.addEventListener('mouseup', () => clearTimeout(pt));
    el.addEventListener('mouseleave', () => clearTimeout(pt));
    el.addEventListener('click', (e) => { if (e.ctrlKey || e.metaKey || selectedIds.size > 0) { e.preventDefault(); e.stopPropagation(); toggleSelectMessage(msgId); } });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); openContextMenu(e.clientX, e.clientY, msgId); });
}

function openContextMenu(x, y, id) {
    contextTargetId = id;
    const m = messageMap.get(id), menu = document.getElementById('context-menu');
    document.getElementById('ctx-copy-btn').style.display = (m?.type === 'file' && !m.mimeType?.startsWith('image/')) ? 'none' : 'flex';
    document.getElementById('ctx-download-btn').style.display = (m?.type === 'file' || m?.type === 'album') ? 'flex' : 'none';
    menu.classList.remove('hidden');
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 10))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 10))}px`;
}
function closeContextMenu() { document.getElementById('context-menu')?.classList.add('hidden'); }
function ctxAction(a) {
    const id = contextTargetId; closeContextMenu(); if (!id) return;
    if (a === 'select') toggleSelectMessage(id);
    else if (a === 'copy') { selectedIds.clear(); selectedIds.add(id); copySelectedItems(); }
    else if (a === 'download') { selectedIds.clear(); selectedIds.add(id); downloadSelectedMedia(); }
    else if (a === 'reply') { selectedIds.clear(); selectedIds.add(id); replySelected(); }
    else if (a === 'delete') removeMessageLocal(id, true);
}
function toggleSelectMessage(id) {
    const el = document.getElementById(`msg-${id}`); if (!el) return;
    if (selectedIds.has(id)) { selectedIds.delete(id); el.classList.remove('msg-selected', 'msg-row-selected'); }
    else { selectedIds.add(id); el.classList.add('msg-selected', 'msg-row-selected'); }
    updateSelectionHeader();
}
function exitSelectionMode() {
    selectedIds.forEach(id => document.getElementById(`msg-${id}`)?.classList.remove('msg-selected', 'msg-row-selected'));
    selectedIds.clear(); updateSelectionHeader();
}
function updateSelectionHeader() {
    const n = document.getElementById('normal-header'), s = document.getElementById('selection-header');
    if (!selectedIds.size) { s.classList.add('hidden'); n.classList.remove('hidden'); return; }
    n.classList.add('hidden'); s.classList.remove('hidden');
    document.getElementById('selected-count').innerText = selectedIds.size;
    document.getElementById('sel-reply-btn').style.display = selectedIds.size === 1 ? 'flex' : 'none';
    document.getElementById('quick-reactions').style.display = selectedIds.size === 1 ? 'flex' : 'none';
    let dl = false, cp = false;
    selectedIds.forEach(id => {
        const m = messageMap.get(id); if (!m) return;
        if (m.type === 'file' || m.type === 'album') dl = true;
        if (m.type === 'text' || m.type === 'album' || m.mimeType?.startsWith('image/')) cp = true;
    });
    document.getElementById('sel-download-btn').style.display = dl ? 'flex' : 'none';
    document.getElementById('sel-copy-btn').style.display = cp ? 'flex' : 'none';
}
async function copySelectedItems() {
    const msgs = Array.from(selectedIds).map(id => messageMap.get(id)).filter(Boolean).sort((a, b) => a.timestamp - b.timestamp);
    const blobs = [];
    msgs.forEach(m => {
        if (m.type === 'file' && m.mimeType?.startsWith('image/') && m.blob) blobs.push(m.blob);
        else if (m.type === 'album') m.items?.forEach(i => { if (i.blob) blobs.push(i.blob); });
    });
    const texts = msgs.filter(m => m.type === 'text' || m.caption);
    try {
        if (blobs.length && navigator.clipboard && window.ClipboardItem) {
            const limited = blobs.slice(0, MAX_MULTI_COPY_IMAGES);
            if (blobs.length > MAX_MULTI_COPY_IMAGES) showToast(`Copying first ${MAX_MULTI_COPY_IMAGES} images`);
            await copyImagesSeparatelyToClipboard(limited);
        } else if (texts.length) {
            await navigator.clipboard.writeText(texts.map(m => m.type === 'text' ? m.text : m.caption).join("\n"));
            showToast("Copied");
        } else showToast("Use Download for files");
    } catch (e) { showToast("Clipboard blocked"); }
    exitSelectionMode();
}
function downloadSelectedMedia() {
    let delay = 0;
    selectedIds.forEach(id => {
        const m = messageMap.get(id); if (!m) return;
        if (m.type === 'file' && m.blob) { setTimeout(() => triggerBlobDownload(m.blob, m.fileName), delay); delay += 180; }
        else if (m.type === 'album') m.items?.forEach(i => { if (i.blob) { setTimeout(() => triggerBlobDownload(i.blob, i.fileName), delay); delay += 180; } });
    });
    exitSelectionMode();
}
function deleteSelectedItems() { const ids = Array.from(selectedIds); exitSelectionMode(); ids.forEach(id => removeMessageLocal(id, true)); }
function removeMessageLocal(id, broadcast) {
    messageMap.delete(id); deleteMessageFromDB(id); document.getElementById(`msg-${id}`)?.remove();
    if (broadcast) broadcastPacket({ type: 'delete', id });
}
function replySelected() {
    if (selectedIds.size !== 1) return;
    const msg = messageMap.get(Array.from(selectedIds)[0]); exitSelectionMode(); if (!msg) return;
    const senderName = msg.sender === 'me' ? 'You' : (msg.senderName || document.getElementById('peer-name-display').innerText || 'Partner');
    const preview = msg.type === 'text' ? msg.text : (msg.type === 'album' ? (msg.caption || `${msg.items.length} Photos`) : (msg.caption || msg.fileName || 'File'));
    activeReply = { id: msg.id, senderName, preview };
    document.getElementById('reply-sender').innerText = senderName;
    document.getElementById('reply-preview').innerText = preview;
    document.getElementById('reply-bar').classList.remove('hidden');
    document.getElementById('msg-input').focus();
}
function cancelReply() { activeReply = null; document.getElementById('reply-bar').classList.add('hidden'); }
function sendReaction(e) { if (selectedIds.size !== 1) return; const id = Array.from(selectedIds)[0]; exitSelectionMode(); applyReactionLocal(id, e, true); }
async function applyReactionLocal(id, emoji, broadcast) {
    const msg = messageMap.get(id); if (!msg) return;
    msg.reaction = msg.reaction === emoji ? '' : emoji;
    await saveMessageToDB(msg);
    const badge = document.getElementById(`react-${id}`);
    if (badge) { badge.innerText = msg.reaction || ''; badge.classList.toggle('hidden', !msg.reaction); }
    if (broadcast) broadcastPacket({ type: 'reaction', id, emoji });
}

let lastRenderedSenderKey = '';
function renderMessage(msg, animate) {
    const c = document.getElementById('messages-container'); if (!c) return;
    const isMe = msg.sender === 'me';
    const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const wrapper = document.createElement('div');
    wrapper.id = `msg-${msg.id}`;
    wrapper.className = `flex ${isMe ? 'justify-end' : 'justify-start'} p-0.5 ${animate ? 'msg-animate' : ''}`;
    const isMedia = msg.type === 'album' || (msg.type === 'file' && (msg.mimeType?.startsWith('image/') || msg.mimeType?.startsWith('video/')));
    const bubble = document.createElement('div');
    const isAIMsg = !isMe && msg.senderName === 'Zap AI';
    bubble.className = `bubble-card max-w-[85%] rounded-2xl ${isMedia ? 'p-1.5' : 'px-3 py-2'} shadow-sm text-[14.5px] relative ${isMe ? 'bubble-out-plush rounded-tr-sm' : (isAIMsg ? 'bubble-ai rounded-tl-sm' : 'bubble-in-plush rounded-tl-sm')}`;

    const currentSenderKey = isMe ? '__ME__' : (msg.senderName || 'Member');
    const isSameAsPrev = (currentSenderKey === lastRenderedSenderKey);
    lastRenderedSenderKey = currentSenderKey;
    if (isSameAsPrev) wrapper.classList.replace('p-0.5', 'py-[1px]');
    const senderTag = (!isMe && !isSameAsPrev && (roomMode === 'group' || msg.senderName === 'Zap AI' || msg.senderName?.startsWith('Drop (')))
        ? `<div class="text-[10.5px] font-bold text-emerald-300 mb-0.5 px-1">${escapeHTML(msg.senderName || 'Member')}</div>` : '';
    const replyHTML = msg.replyTo ? `<div class="mb-1.5 px-2.5 py-1 rounded-lg bg-black/20 border-l-2 border-emerald-400 text-xs"><div class="font-bold text-emerald-300 text-[10.5px]">${escapeHTML(msg.replyTo.senderName)}</div><div class="text-slate-200/90 truncate">${escapeHTML(msg.replyTo.preview)}</div></div>` : '';
    const tickClass = msg.delivered ? 'fa-solid fa-check-double text-emerald-300 text-[10px]' : 'fa-solid fa-check text-slate-400 text-[10px]';
    const reactHTML = `<span id="react-${msg.id}" class="${msg.reaction ? '' : 'hidden'} absolute -bottom-2.5 ${isMe ? 'left-2' : 'right-2'} bg-slate-800 border border-slate-600 shadow rounded-full px-1.5 py-0.5 text-xs leading-none z-10">${msg.reaction || ''}</span>`;

    if (msg.type === 'text') {
        bubble.innerHTML = `${senderTag}${replyHTML}<p class="whitespace-pre-wrap break-words leading-snug">${linkifyHTML(msg.text)}</p>
            <div class="text-[10px] text-slate-400 text-right mt-1 flex items-center justify-end gap-1.5">
                <button type="button" onclick="quickCopyText('${msg.id}', event)" title="Copy" class="hover:text-white px-0.5"><i class="fa-regular fa-copy text-[10px]"></i></button>
                <span>${timeStr}</span>${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}
            </div>${reactHTML}`;
    } else if (msg.type === 'album') {
        const count = msg.items.length, show = Math.min(count, 4);
        let cells = '';
        for (let i = 0; i < show; i++) {
            const ov = (i === 3 && count > 4) ? `<div class="absolute inset-0 bg-black/60 flex items-center justify-center text-white font-bold text-xl">+${count - 4}</div>` : '';
            cells += `<div class="${(count === 3 && i === 0) ? 'album-cell span-row' : 'album-cell'}"><img src="${URL.createObjectURL(msg.items[i].blob)}">${ov}</div>`;
        }
        bubble.innerHTML = `${senderTag}${replyHTML}<div onclick="openAlbumModal('${msg.id}')" class="album-grid ${count === 2 ? 'count-2' : ''} relative">${cells}<div class="absolute top-2 left-2 bg-black/65 text-white text-[10px] font-semibold px-2 py-0.5 rounded-full">${count}</div></div>
            ${msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${linkifyHTML(msg.caption)}</p>` : ''}
            <div class="px-1.5 pt-1 pb-0.5 flex items-center justify-between text-[10px] text-slate-400"><span>${formatSize(msg.size)}</span><div class="flex items-center gap-1"><span>${timeStr}</span>${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}</div></div>${reactHTML}`;
    } else if (msg.type === 'file') {
        const url = URL.createObjectURL(msg.blob);
        if (msg.mimeType?.startsWith('image/') || msg.mimeType?.startsWith('video/')) {
            const inner = msg.mimeType.startsWith('image/') ? `<img src="${url}">` : `<video src="${url}"></video><div class="absolute inset-0 flex items-center justify-center bg-black/25"><div class="w-10 h-10 rounded-full bg-black/65 text-white flex items-center justify-center"><i class="fa-solid fa-play ml-0.5"></i></div></div>`;
            bubble.innerHTML = `${senderTag}${replyHTML}<div onclick="openLightbox('${msg.id}')" class="square-media-box">${inner}</div>
                ${msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug px-1.5 pt-1.5 text-[14px]">${linkifyHTML(msg.caption)}</p>` : ''}
                <div class="px-1.5 pt-1 pb-0.5 flex items-center justify-between text-[10px] text-slate-400"><span>${formatSize(msg.fileSize)}</span><div class="flex items-center gap-1"><span>${timeStr}</span>${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}</div></div>${reactHTML}`;
        } else {
            const isAudio = msg.mimeType?.startsWith('audio/') || /\.(mp3|wav|m4a|amr|ogg)$/i.test(msg.fileName || '');
            const isPdf = msg.mimeType === 'application/pdf' || msg.fileName?.toLowerCase().endsWith('.pdf');
            if (isAudio) {
                bubble.innerHTML = `${senderTag}${replyHTML}
                    <div class="bg-black/25 rounded-xl p-2 min-w-[220px] space-y-1.5">
                        <div class="flex items-center justify-between text-[11px] text-emerald-300 font-semibold">
                            <span class="truncate max-w-[160px]"><i class="fa-solid fa-music mr-1"></i>${escapeHTML(msg.fileName || 'Audio')}</span>
                            <a href="${url}" download="${escapeHTML(msg.fileName)}" onclick="event.stopPropagation()" class="w-6 h-6 bg-emerald-600 text-white rounded-full flex items-center justify-center shrink-0"><i class="fa-solid fa-download text-[10px]"></i></a>
                        </div>
                        <audio src="${url}" controls preload="metadata" class="w-full h-8"></audio>
                    </div>
                    ${msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug pt-1 text-[14px]">${linkifyHTML(msg.caption)}</p>` : ''}
                    <div class="pt-1 flex items-center justify-between text-[10px] text-slate-400 gap-3"><span>${formatSize(msg.fileSize)}</span><div class="flex items-center gap-1"><span>${timeStr}</span>${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}</div></div>${reactHTML}`;
            } else {
            bubble.innerHTML = `${senderTag}${replyHTML}
                <div onclick="openDocumentFile('${msg.id}')" class="cursor-pointer flex items-center justify-between gap-3 bg-black/25 hover:bg-black/35 px-3 py-2 rounded-xl min-w-[160px]">
                    <div class="flex items-center gap-2.5"><i class="fa-solid ${isPdf ? 'fa-file-pdf text-rose-400' : 'fa-file-lines text-emerald-300'} text-lg"></i><span class="font-bold text-xs">${isPdf ? 'PDF' : escapeHTML((msg.fileName.split('.').pop() || 'FILE').toUpperCase().slice(0, 5))}</span></div>
                    <a href="${url}" download="${escapeHTML(msg.fileName)}" onclick="event.stopPropagation()" class="w-7 h-7 bg-emerald-600 text-white rounded-full flex items-center justify-center shrink-0"><i class="fa-solid fa-download text-[11px]"></i></a>
                </div>
                ${msg.caption ? `<p class="whitespace-pre-wrap break-words leading-snug pt-1 text-[14px]">${linkifyHTML(msg.caption)}</p>` : ''}
                <div class="pt-1 flex items-center justify-between text-[10px] text-slate-400 gap-3"><span>${formatSize(msg.fileSize)}</span><div class="flex items-center gap-1"><span>${timeStr}</span>${isMe ? `<i id="tick-${msg.id}" class="${tickClass}"></i>` : ''}</div></div>${reactHTML}`;
            }
        }
    }
    attachInteractionHandlers(wrapper, msg.id);
    wrapper.appendChild(bubble); c.appendChild(wrapper);
    if (animate) c.scrollTop = c.scrollHeight;
}

function showChatScreen() { document.getElementById('home-screen').style.display = 'none'; document.getElementById('chat-screen').style.display = 'grid'; syncAppHeight(); }
function setStatus(text, color, showBtn = false) {
    const t = document.getElementById('status-text'), d = document.getElementById('status-dot'), b = document.getElementById('status-reconnect-btn');
    if (t) t.innerText = showBtn ? '' : text;
    if (d) d.className = color === 'green' ? 'status-ring relative inline-flex rounded-full h-2 w-2 bg-emerald-400' : (color === 'red' || showBtn ? 'relative inline-flex rounded-full h-2 w-2 bg-rose-400' : 'status-ring relative inline-flex rounded-full h-2 w-2 bg-amber-400');
    if (b) b.classList.toggle('hidden', !showBtn);
}
function toggleMenu() { document.getElementById('call-menu')?.classList.add('hidden'); document.getElementById('dropdown-menu')?.classList.toggle('hidden'); }
function toggleCallMenu() { document.getElementById('dropdown-menu')?.classList.add('hidden'); document.getElementById('call-menu')?.classList.toggle('hidden'); }
document.addEventListener('click', (e) => {
    if (!e.target.closest('.relative')) { document.getElementById('dropdown-menu')?.classList.add('hidden'); document.getElementById('call-menu')?.classList.add('hidden'); }
    if (!e.target.closest('#context-menu')) closeContextMenu();
});
function showTransferProgress(n, p) { document.getElementById('transfer-bar').classList.remove('hidden'); document.getElementById('transfer-filename').innerText = n; document.getElementById('transfer-percent').innerText = p + '%'; document.getElementById('transfer-progress').style.width = p + '%'; }
function hideTransferProgress() { setTimeout(() => document.getElementById('transfer-bar').classList.add('hidden'), 600); }
function escapeHTML(s) { return String(s).replace(/[&<>'"]/g, t => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[t])); }

// ==============================================================================
// CLEAN SLASH URL ROUTER ON PAGE LOAD
// ==============================================================================
window.addEventListener('DOMContentLoaded', async () => {
    syncAppHeight();
    await initDB();

    const path = window.location.pathname;
    const params = new URLSearchParams(window.location.search);

    // 1. /drop/<hostId>?t=<token>&exp=<ms>&max=<MB> — Anonymous One-Time File Drop
    if (path.startsWith('/drop/')) {
        const hostId = decodeURIComponent(path.replace('/drop/', '').split('/')[0]);
        enterDropUploadMode(hostId, params.get('t'), Number(params.get('exp') || 0), Number(params.get('max') || 10));
        return;
    }

    // 2. /chats — Full-page Chats & Pinned list
    if (path === '/chats') {
        showChatScreen();
        openHistoryModal();
        return;
    }

    // 3. /room/<roomId> OR ?room=<roomId> — Direct Join without PIN
    const roomFromPath = path.startsWith('/room/') ? decodeURIComponent(path.replace('/room/', '').split('/')[0]) : '';
    const roomFromUrl = (roomFromPath || params.get('room') || '').trim();
    if (roomFromUrl && roomFromUrl.startsWith('zap-') && roomFromUrl !== myPeerId) {
        if (params.get('mode') === 'group') { roomMode = 'group'; localStorage.setItem('zap_room_mode', 'group'); }
        localStorage.setItem('zap_partner_id', roomFromUrl);
        localStorage.setItem('zap_paired', 'true');
        setAppRoute(`/room/${encodeURIComponent(roomFromUrl)}`);
        showChatScreen();
        await loadMessagesFromDB(roomFromUrl);
        bootPeerNetwork(false);
        return;
    }

    // 4. Auto-open pinned chat or last active chat
    const pinnedId = getPinnedPeerId();
    if (pinnedId) {
        const pe = getConnectionHistory().find(i => i.peerId === pinnedId);
        if (pe) {
            localStorage.setItem('zap_partner_id', pe.peerId);
            localStorage.setItem('zap_peer_name', pe.name);
            localStorage.setItem('zap_paired', 'true');
            if (pe.avatar) localStorage.setItem('zap_peer_dp', pe.avatar);
        }
    }
    if (localStorage.getItem('zap_paired') === 'true') {
        showChatScreen();
        const curName = localStorage.getItem('zap_peer_name');
        if (curName) document.getElementById('peer-name-display').innerText = curName;
        updatePeerAvatarUI(localStorage.getItem('zap_peer_dp') || '');
        await loadMessagesFromDB();
        bootPeerNetwork(false);
    }
});

window.addEventListener('beforeunload', () => {
    peersMap.forEach(v => { try { v.conn?.close(); } catch (e) {} });
    if (peer) peer.destroy();
});

// ==============================================================================
// ROOM INFO PANEL, HOST KICK, END FOR ALL & LEAVE ROOM
// ==============================================================================
function isRoomHost() {
    return localStorage.getItem('zap_is_host') === 'true';
}

function openRoomInfoModal() {
    const listEl = document.getElementById('room-members-list');
    const countEl = document.getElementById('room-info-count');
    const endBtn = document.getElementById('btn-host-end-room');
    if (!listEl) return;

    const totalOnline = getConnectedCount() + 1;
    if (countEl) countEl.innerText = `${totalOnline} online`;
    if (endBtn) endBtn.classList.toggle('hidden', !isRoomHost());

    listEl.innerHTML = '';

    // Self row
    const selfRow = document.createElement('div');
    selfRow.className = 'flex items-center justify-between gap-2.5 p-2.5 rounded-2xl bg-emerald-500/15 border border-emerald-400/30';
    selfRow.innerHTML = `
        <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-9 h-9 rounded-full overflow-hidden bg-slate-800 flex items-center justify-center text-emerald-300 shrink-0">
                ${myAvatarData ? `<img src="${myAvatarData}" class="w-full h-full object-cover">` : '<i class="fa-solid fa-user text-xs"></i>'}
            </div>
            <div class="min-w-0">
                <div class="text-sm font-semibold truncate">${escapeHTML(myDeviceName || 'You')} <span class="text-[10px] text-emerald-300">(You)</span></div>
                <div class="text-[10px] text-emerald-400">${isRoomHost() ? 'Host • Online' : 'Online'}</div>
            </div>
        </div>
        <button type="button" onclick="closeRoomInfoModal(); openProfileModal();" class="text-[11px] bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded-lg font-semibold">Edit</button>
    `;
    listEl.appendChild(selfRow);

    // Connected peers
    peersMap.forEach((entry, pid) => {
        const isOnline = !!entry.conn?.open;
        const lastStr = isOnline ? 'Online' : (entry.lastActive ? 'Last active ' + new Date(entry.lastActive).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Offline');
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between gap-2.5 p-2.5 rounded-2xl bg-slate-800/80 border border-slate-700/70';
        row.innerHTML = `
            <div class="flex items-center gap-2.5 min-w-0">
                <div class="w-9 h-9 rounded-full overflow-hidden bg-slate-900 flex items-center justify-center text-slate-300 shrink-0">
                    ${entry.avatar ? `<img src="${entry.avatar}" class="w-full h-full object-cover">` : '<i class="fa-solid fa-user text-xs"></i>'}
                </div>
                <div class="min-w-0">
                    <div class="text-sm font-semibold truncate">${escapeHTML(entry.name || 'Member')}</div>
                    <div class="text-[10px] ${isOnline ? 'text-emerald-400' : 'text-slate-400'}">${lastStr}</div>
                </div>
            </div>
            ${isRoomHost() ? `<button type="button" onclick="kickMember('${pid}')" class="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/40 text-rose-300 text-[11px] font-semibold">Remove</button>` : ''}
        `;
        listEl.appendChild(row);
    });

    document.getElementById('room-info-modal').classList.remove('hidden');
}

function closeRoomInfoModal() {
    document.getElementById('room-info-modal')?.classList.add('hidden');
}

function kickMember(pid) {
    if (!isRoomHost()) return;
    const entry = peersMap.get(pid);
    if (!entry) return;
    if (!confirm(`Remove "${entry.name || 'this member'}" from the room?`)) return;
    try {
        if (entry.conn?.open) entry.conn.send({ type: 'kicked' });
        setTimeout(() => { try { entry.conn?.close(); } catch (e) {} }, 250);
    } catch (e) {}
    peersMap.delete(pid);
    updateRoomHeaderStatus();
    openRoomInfoModal();
    showToast(`${entry.name || 'Member'} removed`);
}

async function hostEndAndDeleteRoom() {
    if (!isRoomHost()) return;
    if (!confirm('End and delete this room and all messages for EVERYONE?')) return;
    broadcastPacket({ type: 'room-ended' });
    await wipeCurrentRoomLocally('Room ended for everyone');
}

async function leaveCurrentRoom() {
    closeRoomInfoModal();
    if (!confirm('Leave this room?')) return;
    broadcastPacket({ type: 'member-left', peerId: myPeerId, name: myDeviceName });
    if (conn) { try { conn.close(); } catch (e) {} conn = null; }
    peersMap.forEach(v => { try { v.conn?.close(); } catch (e) {} });
    peersMap.clear();
    localStorage.removeItem('zap_paired');
    localStorage.removeItem('zap_is_host');
    startNewConnection();
}

async function wipeCurrentRoomLocally(toastText) {
    closeRoomInfoModal();
    const activePeer = getActivePartnerId();
    if (db && activePeer) {
        const tx = db.transaction("messages", "readwrite"), store = tx.objectStore("messages");
        const all = await new Promise(res => { store.getAll().onsuccess = e => res(e.target.result); });
        all.forEach(m => { if (m.chatId === activePeer) store.delete(m.id); });
    }
    if (activePeer) {
        localStorage.setItem('zap_conn_history', JSON.stringify(getConnectionHistory().filter(i => i.peerId !== activePeer)));
        if (getPinnedPeerId() === activePeer) localStorage.removeItem('zap_pinned_peer_id');
    }
    peersMap.forEach(v => { try { v.conn?.close(); } catch (e) {} });
    peersMap.clear();
    conn = null;
    messageMap.clear();
    const c = document.getElementById('messages-container');
    if (c) c.innerHTML = '';
    ['zap_partner_id', 'zap_peer_name', 'zap_peer_dp', 'zap_paired', 'zap_is_host'].forEach(k => localStorage.removeItem(k));
    showToast(toastText);
    startNewConnection();
}

// ==============================================================================
// @ai / @AI ASSISTANT (1-to-1 & Group, Daily Quota via Vercel Env)
// ==============================================================================
function getTodayKey() {
    return new Date().toISOString().slice(0, 10);
}

function getAIUsageCount() {
    try {
        const raw = JSON.parse(localStorage.getItem('zap_ai_usage') || '{}');
        return raw.date === getTodayKey() ? Number(raw.count || 0) : 0;
    } catch (e) { return 0; }
}

function incrementAIUsageCount() {
    const next = getAIUsageCount() + 1;
    localStorage.setItem('zap_ai_usage', JSON.stringify({ date: getTodayKey(), count: next }));
    return next;
}

async function handleAIPromptIfTriggered(rawText) {
    // Match "@ai " or "@AI " (case-insensitive) followed by a space and prompt
    if (!/^@ai\s+/i.test(rawText)) return;
    const prompt = rawText.replace(/^@ai\s+/i, '').trim();
    if (!prompt) return;

    const usedToday = getAIUsageCount();
    const thinkingId = 'ai-' + Date.now();
    const thinkingMsg = {
        id: thinkingId,
        chatId: getActivePartnerId(),
        sender: 'peer',
        senderName: 'Zap AI',
        type: 'text',
        text: 'Thinking... 0s',
        timestamp: Date.now(),
        size: 20
    };
    messageMap.set(thinkingId, thinkingMsg);
    renderMessage(thinkingMsg, true);
    const thinkP = document.querySelector(`#msg-${thinkingId} p`);
    if (thinkP) thinkP.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin text-emerald-400 mr-1.5"></i>Zap AI is thinking... <span id="ai-sec-${thinkingId}">0s</span>`;
    let aiSecs = 0;
    const aiTimer = setInterval(() => {
        aiSecs++;
        const secEl = document.getElementById(`ai-sec-${thinkingId}`);
        if (secEl) secEl.innerText = `${aiSecs}s`;
    }, 1000);

    // Collect last 20 text messages from current chat for context
    const recentHistory = [];
    messageMap.forEach((m) => {
        if (m.id !== thinkingId && m.type === 'text' && m.text) {
            recentHistory.push({
                sender: m.sender === 'me' ? (myDeviceName || 'You') : (m.senderName || 'Member'),
                text: String(m.text).slice(0, 300),
                ts: m.timestamp || 0
            });
        }
    });
    recentHistory.sort((a, b) => a.ts - b.ts);
    const historyPayload = recentHistory.slice(-20).map(({ sender, text }) => ({ sender, text }));

    try {
        const res = await fetch('/api/ai', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt, history: historyPayload, usedToday })
        });
        const data = await res.json().catch(() => ({}));
        const rawReply = data?.reply || 'AI अभी उपलब्ध नहीं है।';
        const replyText = String(rawReply).replace(/[*#>`]+/g, '').trim();

        if (res.ok && data.ok) {
            incrementAIUsageCount();
        }

        const aiMsg = {
            id: thinkingId,
            chatId: getActivePartnerId(),
            sender: 'peer',
            senderName: 'Zap AI',
            type: 'text',
            text: replyText,
            timestamp: Date.now(),
            size: replyText.length * 2
        };

        clearInterval(aiTimer);
        document.getElementById(`msg-${thinkingId}`)?.remove();
        messageMap.set(thinkingId, aiMsg);
        renderMessage(aiMsg, true);
        await saveMessageToDB(aiMsg);

        // Broadcast AI answer to connected peers in 1-to-1 or Group
        broadcastPacket({
            type: 'text',
            id: aiMsg.id,
            senderName: 'Zap AI',
            text: aiMsg.text,
            timestamp: aiMsg.timestamp
        });
    } catch (e) {
        clearInterval(aiTimer);
        document.getElementById(`msg-${thinkingId}`)?.remove();
        showToast('AI request failed');
    }
}

/**
 * media.js — WhatsApp Album Grid, Square Previews, Lightbox, Document Viewer & Live Speech-to-Text
 */
let currentLightboxList = [];
let currentLightboxIndex = 0;
let currentAlbumMsg = null;

let recognition = null;
let isListening = false;
let speechBaseText = '';

/**
 * LIVE SPEECH-TO-TEXT (On-the-spot editable before sending)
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
 * ALBUM GALLERY DRAWER
 */
function openAlbumModal(albumId) {
    if (selectedIds.size > 0) return;
    const album = messageMap.get(albumId);
    if (!album || !album.items) return;

    currentAlbumMsg = album;
    document.getElementById('album-modal-title').innerText = `${album.items.length} Photos`;
    document.getElementById('album-modal-sub').innerText = formatSize(album.size);

    const grid = document.getElementById('album-grid-list');
    grid.innerHTML = '';

    album.items.forEach((item, idx) => {
        const url = URL.createObjectURL(item.blob);
        const sizeStr = formatSize(item.fileSize);
        const cell = document.createElement('div');
        cell.className = 'relative aspect-square rounded-xl overflow-hidden bg-slate-900 border border-white/10 group cursor-pointer';
        cell.innerHTML = `
            <img src="${url}" class="w-full h-full object-cover" style="object-position: center 15%;">
            <div class="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-black/85 to-transparent flex items-center justify-between text-white text-[11px]">
                <span>${sizeStr}</span>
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
    if (currentAlbumMsg.items.length > MAX_MULTI_COPY_IMAGES) {
        showToast(`Copying first ${MAX_MULTI_COPY_IMAGES} images`);
    }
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
 * FULL-SCREEN MEDIA LIGHTBOX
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
    const counterEl = document.getElementById('lb-counter');
    if (currentLightboxList.length > 1) {
        counterEl.innerText = `${currentLightboxIndex + 1} / ${currentLightboxList.length}`;
        counterEl.classList.remove('hidden');
    } else {
        counterEl.classList.add('hidden');
    }

    document.getElementById('lb-meta').innerText = formatSize(item.fileSize);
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

function openDocumentFile(msgId) {
    if (selectedIds.size > 0) return;
    const msg = messageMap.get(msgId);
    if (!msg || !msg.blob) return;
    const url = URL.createObjectURL(msg.blob);
    if (msg.mimeType === 'application/pdf' || (msg.fileName && msg.fileName.toLowerCase().endsWith('.pdf'))) {
        window.open(url, '_blank');
    } else {
        triggerBlobDownload(msg.blob, msg.fileName);
    }
}

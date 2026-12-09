import {
  getSavedRoom, saveRoom, clearRoom,
  saveMessageRecord, updateMessageTick, markOutgoingRead,
  getAllMessages, clearAllMessages, enforceRetentionAndCap
} from './storage.js';
import { VoksaQrRtc } from './crypto-rtc.js';
import {
  showToast, appendBubbleToStream, setBubbleTickUI,
  setTransferProgressUI, formatBytes, copyImagesToClipboard
} from './ui-chat.js';

const MASTER_ACCESS_CODE = 'Voksa2026';
const UNLOCK_KEY = 'voksa_unlocked_v5';
const LARGE_FILE_THRESHOLD = 20 * 1024 * 1024; // > 20 MB stays in RAM only (auto-cleared on browser close)

let rtc = null;
let currentShareUrl = '';
let scanStream = null;
let scanRafId = null;

const unreadIncomingIds = new Set();
const ramOnlyMessages = []; // Cleared automatically when tab/browser closes

const selectedRecords = new Map();
let lightboxCurrentMsg = null;

let recognition = null, isListening = false, manualStop = false, voiceBuffer = '';

function initApp() {
  enforceRetentionAndCap().catch(() => {});

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      const stream = document.getElementById('chatStream');
      if (stream) stream.scrollTop = stream.scrollHeight;
    });
  }

  const params = new URLSearchParams(location.search);
  if (params.get('key') === MASTER_ACCESS_CODE) localStorage.setItem(UNLOCK_KEY, '1');

  if (localStorage.getItem(UNLOCK_KEY) !== '1') {
    document.getElementById('accessModal').classList.remove('hidden');
    document.getElementById('btnUnlockMaster').onclick = () => {
      if (document.getElementById('inpMasterCode').value.trim() === MASTER_ACCESS_CODE) {
        localStorage.setItem(UNLOCK_KEY, '1');
        document.getElementById('accessModal').classList.add('hidden');
        bootApp(params);
      } else {
        showToast('Wrong passcode');
      }
    };
    return;
  }

  bootApp(params);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}

function bootApp(params) {
  const joinRoomId = (params.get('room') || '').trim();
  const joinSecret = (params.get('s') || '').trim();

  if (joinRoomId && joinSecret) {
    saveRoom({ roomId: joinRoomId, secret: joinSecret, role: 'joiner' });
    history.replaceState({}, '', '/');
  }

  rtc = new VoksaQrRtc({
    onNetworkState: (st) => {
      const top = document.getElementById('lblNetStatusTop');
      if (top) top.textContent = st;
    },
    onPeerStatusChanged: async (isOnline) => {
      updateRoomHeader();
      if (isOnline) {
        stopScanner();
        await showChatScreen();
        if (document.visibilityState === 'visible') flushReadReceipts();
      }
    },
    onIncomingText: async (pkt) => {
      const msg = { id: pkt.id, kind: 'text', text: pkt.text, dir: 'in', ts: pkt.ts };
      await saveMessageRecord(msg);
      appendBubbleToStream(msg, bubbleHandlers);

      if (document.visibilityState === 'visible') rtc.sendReadAck([pkt.id]);
      else unreadIncomingIds.add(pkt.id);
    },
    onIncomingFile: async (pkt) => {
      const isLargeRamOnly = (pkt.size || 0) > LARGE_FILE_THRESHOLD;
      const msg = {
        id: pkt.id, kind: 'file', name: pkt.name, size: pkt.size,
        mime: pkt.mime, blob: pkt.blob, dir: 'in', ts: pkt.ts, ramOnly: isLargeRamOnly
      };

      if (isLargeRamOnly) ramOnlyMessages.push(msg);
      else await saveMessageRecord(msg);

      appendBubbleToStream(msg, bubbleHandlers);
      if (document.visibilityState === 'visible') rtc.sendReadAck([pkt.id]);
      else unreadIncomingIds.add(pkt.id);
    },
    onMessageDelivered: async (msgId) => {
      await updateMessageTick(msgId, 2);
      setBubbleTickUI(msgId, 2);
    },
    onMessagesRead: async (msgIds) => {
      await markOutgoingRead(msgIds);
      if (Array.isArray(msgIds)) msgIds.forEach((id) => setBubbleTickUI(id, 3));
    }
  });

  rtc.start();
  setupUIEvents();
  setupVoiceMic();

  const savedRoom = getSavedRoom();
  if (savedRoom) {
    showChatScreen();
  } else {
    showQrScreen();
  }
}

function showQrScreen() {
  document.getElementById('chatScreen').classList.add('hidden');
  document.getElementById('qrScreen').classList.remove('hidden');
}

async function showChatScreen() {
  const room = getSavedRoom();
  if (!room) {
    showQrScreen();
    return;
  }
  stopScanner();
  document.getElementById('qrScreen').classList.add('hidden');
  document.getElementById('chatScreen').classList.remove('hidden');
  updateRoomHeader();

  const stream = document.getElementById('chatStream');
  stream.innerHTML = '';

  const diskMsgs = await getAllMessages();
  const merged = [...diskMsgs, ...ramOnlyMessages].sort((a, b) => a.ts - b.ts);
  merged.forEach((m) => appendBubbleToStream(m, bubbleHandlers));

  flushReadReceipts();
  rtc.syncConnection();
}

function updateRoomHeader() {
  const room = getSavedRoom();
  if (!room) return;
  const online = rtc && rtc.isPeerOnline();
  document.getElementById('chatRoomTitle').textContent = '1-to-1 Device';
  const sub = document.getElementById('chatRoomSub');
  sub.textContent = online ? 'Online' : 'Offline';
  sub.className = online ? 'peer-sub online' : 'peer-sub';
  document.getElementById('chatOnlineDot').className = online ? 'status-dot online' : 'status-dot';
}

function createRoomQr() {
  stopScanner();
  const roomId = Math.random().toString(36).substring(2, 10).toUpperCase();
  const secret = Math.random().toString(36).substring(2, 14) + Math.random().toString(36).substring(2, 8);
  const room = { roomId, secret, role: 'host' };
  saveRoom(room);
  rtc.rebuildForRoom();

  currentShareUrl = `${location.origin}/?key=${encodeURIComponent(MASTER_ACCESS_CODE)}&room=${encodeURIComponent(room.roomId)}&s=${encodeURIComponent(room.secret)}`;
  const container = document.getElementById('qrCodeContainer');
  container.innerHTML = '';
  new QRCode(container, {
    text: currentShareUrl,
    width: 210,
    height: 210,
    correctLevel: QRCode.CorrectLevel.M
  });
  document.getElementById('scannerWrap').classList.add('hidden');
  document.getElementById('qrBoxWrap').classList.remove('hidden');
}

async function startScanner() {
  document.getElementById('qrBoxWrap').classList.add('hidden');
  document.getElementById('scannerWrap').classList.remove('hidden');
  const video = document.getElementById('qrVideo');

  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false
    });
    video.srcObject = scanStream;
    await video.play();

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = () => {
      if (!scanStream) return;
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imgData.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
        if (code && code.data) {
          handleScannedQr(code.data);
          return;
        }
      }
      scanRafId = requestAnimationFrame(tick);
    };
    scanRafId = requestAnimationFrame(tick);
  } catch (_) {
    showToast('Camera blocked');
    stopScanner();
  }
}

function stopScanner() {
  if (scanRafId) {
    cancelAnimationFrame(scanRafId);
    scanRafId = null;
  }
  if (scanStream) {
    scanStream.getTracks().forEach((t) => t.stop());
    scanStream = null;
  }
  const video = document.getElementById('qrVideo');
  if (video) video.srcObject = null;
  document.getElementById('scannerWrap').classList.add('hidden');
}

function handleScannedQr(raw) {
  stopScanner();
  try {
    const parsed = new URL(raw);
    const roomId = (parsed.searchParams.get('room') || '').trim();
    const secret = (parsed.searchParams.get('s') || '').trim();
    if (!roomId || !secret) return showToast('Invalid QR');

    saveRoom({ roomId, secret, role: 'joiner' });
    rtc.rebuildForRoom();
    showChatScreen();
  } catch (_) {
    showToast('Invalid QR');
  }
}

const bubbleHandlers = {
  isSelectionActive: () => selectedRecords.size > 0,
  onToggleSelect: (msg, bubbleEl, checkEl) => {
    if (selectedRecords.has(msg.id)) {
      selectedRecords.delete(msg.id);
      bubbleEl.classList.remove('selected');
      checkEl.classList.add('hidden');
    } else {
      selectedRecords.set(msg.id, { msg, bubbleEl, checkEl });
      bubbleEl.classList.add('selected');
      checkEl.classList.remove('hidden');
    }
    updateSelectionBarUI();
  },
  onOpenLightbox: (msg, isVideo) => openMediaLightbox(msg, isVideo)
};

function updateSelectionBarUI() {
  const bar = document.getElementById('copyBar');
  if (selectedRecords.size === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  document.getElementById('lblSelectedCount').textContent = `${selectedRecords.size} selected`;
  const items = Array.from(selectedRecords.values()).map((x) => x.msg);
  const photoCount = items.filter((m) => m.kind === 'file' && (m.mime || '').startsWith('image/')).length;
  document.getElementById('lblCopyBtnText').textContent = photoCount > 1 ? `Copy (${photoCount})` : 'Copy';
}

function clearAllSelections() {
  selectedRecords.forEach(({ bubbleEl, checkEl }) => {
    bubbleEl.classList.remove('selected');
    checkEl.classList.add('hidden');
  });
  selectedRecords.clear();
  updateSelectionBarUI();
}

function openMediaLightbox(msg, isVideo) {
  lightboxCurrentMsg = msg;
  const url = msg._objectUrl || (msg.blob ? URL.createObjectURL(msg.blob) : msg.url);
  const imgEl = document.getElementById('lightboxImg');
  const vidEl = document.getElementById('lightboxVid');
  const copyBtn = document.getElementById('btnLightboxCopy');
  const dlBtn = document.getElementById('btnLightboxDownload');

  document.getElementById('lightboxSizeBadge').textContent = formatBytes(msg.size);
  dlBtn.href = url;
  dlBtn.download = msg.name || (isVideo ? 'video.mp4' : 'photo.png');

  if (isVideo) {
    imgEl.classList.add('hidden');
    copyBtn.classList.add('hidden');
    vidEl.src = url;
    vidEl.classList.remove('hidden');
    vidEl.play().catch(() => {});
  } else {
    vidEl.pause();
    vidEl.classList.add('hidden');
    copyBtn.classList.remove('hidden');
    imgEl.src = url;
    imgEl.classList.remove('hidden');
  }
  document.getElementById('mediaLightbox').classList.remove('hidden');
}

function closeMediaLightbox() {
  const vidEl = document.getElementById('lightboxVid');
  vidEl.pause();
  vidEl.src = '';
  document.getElementById('mediaLightbox').classList.add('hidden');
  lightboxCurrentMsg = null;
}

function flushReadReceipts() {
  if (document.visibilityState !== 'visible') return;
  if (unreadIncomingIds.size > 0) {
    rtc.sendReadAck(Array.from(unreadIncomingIds));
    unreadIncomingIds.clear();
  }
}

async function handleOneClickPaste() {
  if (!rtc.isPeerOnline()) return showToast('Partner offline');
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await item.getType(imgType);
          const ext = imgType.split('/')[1] || 'png';
          await sendFileMessage(new File([blob], `pasted-${Date.now()}.${ext}`, { type: imgType }));
          return;
        }
        if (item.types.includes('text/plain')) {
          const textBlob = await item.getType('text/plain');
          const txt = (await textBlob.text()).trim();
          if (txt) {
            await sendTextDirect(txt);
            return;
          }
        }
      }
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      const txt = (await navigator.clipboard.readText()).trim();
      if (txt) {
        await sendTextDirect(txt);
        return;
      }
    }
    showToast('Clipboard empty');
  } catch (_) {
    showToast('Paste permission blocked');
  }
}

function setupUIEvents() {
  document.getElementById('btnCreateQr').onclick = createRoomQr;
  document.getElementById('btnNewQr').onclick = createRoomQr;
  document.getElementById('btnScanQr').onclick = startScanner;
  document.getElementById('btnStopScan').onclick = stopScanner;

  document.getElementById('btnCopyRoomLink').onclick = () => {
    if (!currentShareUrl) return;
    navigator.clipboard.writeText(currentShareUrl);
    showToast('Link copied');
  };

  const chatDd = document.getElementById('chatDropdown');
  document.getElementById('btnChatMenu').onclick = (e) => {
    e.stopPropagation();
    chatDd.classList.toggle('hidden');
  };
  document.body.onclick = () => chatDd.classList.add('hidden');

  document.getElementById('btnShowRoomQr').onclick = () => {
    const room = getSavedRoom();
    if (!room) return;
    showQrScreen();
    createRoomQr();
  };

  document.getElementById('btnClearThisChat').onclick = async () => {
    clearAllSelections();
    ramOnlyMessages.length = 0;
    await clearAllMessages();
    document.getElementById('chatStream').innerHTML = '';
    showToast('Cleared');
  };

  document.getElementById('btnUnpairRoom').onclick = async () => {
    clearAllSelections();
    stopVoiceMic();
    stopScanner();
    ramOnlyMessages.length = 0;
    await clearAllMessages();
    clearRoom();
    document.getElementById('qrBoxWrap').classList.add('hidden');
    rtc.rebuildForRoom();
    showQrScreen();
  };

  document.getElementById('btnCancelCopy').onclick = clearAllSelections;
  document.getElementById('btnConfirmCopy').onclick = async () => {
    const items = Array.from(selectedRecords.values()).map((x) => x.msg);
    const photos = items.filter((m) => m.kind === 'file' && (m.mime || '').startsWith('image/'));
    const texts = items.filter((m) => m.kind === 'text').map((m) => m.text);
    if (photos.length > 0) await copyImagesToClipboard(photos);
    else if (texts.length > 0) {
      await navigator.clipboard.writeText(texts.join('\n'));
      showToast('Copied');
    }
    clearAllSelections();
  };

  document.getElementById('btnLightboxClose').onclick = closeMediaLightbox;
  document.getElementById('btnLightboxCopy').onclick = () => {
    if (lightboxCurrentMsg) copyImagesToClipboard([lightboxCurrentMsg]);
  };

  document.getElementById('btnQuickPaste').onclick = handleOneClickPaste;

  const inp = document.getElementById('msgInput');
  inp.oninput = updateFabIcon;
  inp.onfocus = () => {
    setTimeout(() => {
      const stream = document.getElementById('chatStream');
      if (stream) stream.scrollTop = stream.scrollHeight;
    }, 120);
  };
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleFabClick(true);
    }
  };
  document.getElementById('fabMicSend').onclick = (e) => {
    e.preventDefault();
    handleFabClick(true);
  };

  document.getElementById('btnPickFiles').onclick = () => document.getElementById('fileFolderPicker').click();
  document.getElementById('btnOpenCamera').onclick = () => document.getElementById('cameraCapturePicker').click();

  const onFilesChosen = async (e) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) await sendFileMessage(file);
    e.target.value = '';
  };
  document.getElementById('fileFolderPicker').onchange = onFilesChosen;
  document.getElementById('cameraCapturePicker').onchange = onFilesChosen;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopVoiceMic();
    else if (document.visibilityState === 'visible') flushReadReceipts();
  });
}

async function sendTextDirect(text) {
  if (!getSavedRoom()) return;
  if (!rtc.isPeerOnline()) return showToast('Partner offline');

  const msg = {
    id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'text', text, dir: 'out', ts: Date.now(), tick: 1
  };

  await saveMessageRecord(msg);
  appendBubbleToStream(msg, bubbleHandlers);
  await rtc.sendEncryptedText(msg);
}

async function sendTextMessage(keepKeyboardOpen = true) {
  stopVoiceMic();
  if (!getSavedRoom()) return;
  if (!rtc.isPeerOnline()) return showToast('Partner offline');

  const inp = document.getElementById('msgInput');
  const text = inp.value.trim();
  if (!text) return;

  inp.value = '';
  voiceBuffer = '';
  updateFabIcon();
  if (keepKeyboardOpen) inp.focus();

  await sendTextDirect(text);
}

// Start sending ONLY when both devices are Online so transfer does not stall midway
async function sendFileMessage(file) {
  if (!getSavedRoom()) return;
  if (!rtc.isPeerOnline()) {
    return showToast('Wait for both devices Online');
  }

  const mime = file.type || 'application/octet-stream';
  const isLargeRamOnly = file.size > LARGE_FILE_THRESHOLD;

  const msg = {
    id: `f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'file', name: file.name, size: file.size,
    mime, blob: file, dir: 'out', ts: Date.now(), tick: 1, ramOnly: isLargeRamOnly
  };

  if (isLargeRamOnly) ramOnlyMessages.push(msg);
  else await saveMessageRecord(msg);

  appendBubbleToStream(msg, bubbleHandlers);

  const sent = await rtc.sendEncryptedFile(msg, (pct) => {
    setTransferProgressUI(msg.id, pct);
  });

  if (!sent) {
    showToast('Connection dropped');
  }
}

function updateFabIcon() {
  const hasText = document.getElementById('msgInput').value.trim().length > 0;
  document.getElementById('svgMic').classList.toggle('hidden', isListening || hasText);
  document.getElementById('svgStop').classList.toggle('hidden', !isListening);
  document.getElementById('svgSend').classList.toggle('hidden', isListening || !hasText);
}

function setWaveformVisible(show) {
  document.getElementById('msgInput').classList.toggle('hidden', show);
  document.getElementById('btnQuickPaste').classList.toggle('hidden', show);
  document.getElementById('btnPickFiles').classList.toggle('hidden', show);
  document.getElementById('btnOpenCamera').classList.toggle('hidden', show);
  document.getElementById('waveformBox').classList.toggle('hidden', !show);
}

function handleFabClick(keepKeyboard = false) {
  if (isListening) { stopVoiceMic(); return; }
  if (document.getElementById('msgInput').value.trim().length > 0) sendTextMessage(keepKeyboard);
  else startVoiceMic();
}

function setupVoiceMic() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = 'hi-IN';
  recognition.continuous = true;
  recognition.interimResults = true;

  recognition.onstart = () => {
    isListening = true;
    document.getElementById('fabMicSend').classList.add('recording');
    setWaveformVisible(true);
    updateFabIcon();
  };

  recognition.onresult = (e) => {
    let finalPart = '', interimPart = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalPart += t + ' ';
      else interimPart += t;
    }
    if (finalPart) voiceBuffer = (voiceBuffer + ' ' + finalPart).trim();
    document.getElementById('msgInput').value = (voiceBuffer + ' ' + interimPart).trim();
  };

  recognition.onend = () => {
    if (!manualStop && document.visibilityState === 'visible') {
      try { recognition.start(); return; } catch (_) {}
    }
    isListening = false;
    document.getElementById('fabMicSend').classList.remove('recording');
    setWaveformVisible(false);
    updateFabIcon();
  };
}

function startVoiceMic() {
  if (!recognition) return showToast('Voice unsupported');
  manualStop = false;
  voiceBuffer = document.getElementById('msgInput').value.trim();
  try { recognition.start(); } catch (_) {}
}

function stopVoiceMic() {
  manualStop = true;
  isListening = false;
  document.getElementById('fabMicSend').classList.remove('recording');
  setWaveformVisible(false);
  if (recognition) { try { recognition.stop(); } catch (_) {} }
  updateFabIcon();
}

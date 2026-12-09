import {
  getPartner, savePartner, clearPartner,
  saveMessageRecord, updateMessageTick, markOutgoingRead,
  getAllMessages, clearAllMessages, enforceRetentionAndCap
} from './storage.js';
import { VoxaSingleRtc, getMyDeviceId } from './crypto-rtc.js';
import {
  showToast, appendBubbleToStream, setBubbleTickUI,
  setTransferProgressUI, formatBytes, copyImagesToClipboard
} from './ui-chat.js';

const MASTER_ACCESS_CODE = 'voxa2026';
const UNLOCK_KEY = 'voxa_unlocked_v3';
const LARGE_FILE_THRESHOLD = 20 * 1024 * 1024; // > 20 MB stays in RAM only (cleared on browser close)

let rtc = null;
const unreadIncomingIds = new Set();
const ramOnlyMessages = [];
const pendingSendQueue = [];

const selectedRecords = new Map();
let lightboxCurrentMsg = null;

let recognition = null, isListening = false, manualStop = false, voiceBuffer = '';
let activeCall = null, incomingCall = null, localStream = null;
let isMuted = false, isCamOff = false, ringTimer = null, callDurationTimer = null, callSeconds = 0, audioCtx = null;

function initApp() {
  const myId = getMyDeviceId();
  const setupIdEl = document.getElementById('setupMyId');
  if (setupIdEl) setupIdEl.textContent = myId;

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
  const addId = (params.get('add') || '').trim().toUpperCase();
  const addPin = (params.get('pin') || '').trim();
  const addName = (params.get('name') || '').trim();

  if (addId && addPin.length >= 4 && addId !== getMyDeviceId()) {
    savePartner({ peerId: addId, name: addName || addId, pin: addPin });
    history.replaceState({}, '', '/');
  }

  rtc = new VoxaSingleRtc({
    onNetworkState: (st) => {
      const topEl = document.getElementById('lblNetStatusTop');
      if (topEl) topEl.textContent = `${getMyDeviceId()} • ${st}`;
    },
    onPartnerStatusChanged: async (isOnline) => {
      updateChatHeader();
      if (isOnline) {
        await flushQueuedMessages();
        if (document.visibilityState === 'visible') flushReadReceipts();
      }
    },
    onIncomingPairRequest: (remoteDevId, decideCb) => {
      const modal = document.getElementById('approvalModal');
      document.getElementById('approvalMessage').textContent = `Device [${remoteDevId}] wants to connect.`;
      modal.classList.remove('hidden');

      document.getElementById('btnBlockPeer').onclick = () => {
        modal.classList.add('hidden');
        decideCb(false);
      };
      document.getElementById('btnAllowPeer').onclick = async () => {
        const pin = prompt('Enter shared PIN (4+ chars):');
        if (!pin || pin.length < 4) return showToast('PIN must be 4+ chars');
        modal.classList.add('hidden');
        savePartner({ peerId: remoteDevId, name: remoteDevId, pin: pin.trim() });
        decideCb(true, pin.trim());
        await showChatScreen();
      };
    },
    onIncomingText: async (pkt) => {
      const msg = { id: pkt.id, kind: 'text', text: pkt.text, dir: 'in', ts: pkt.ts };
      await saveMessageRecord(msg);
      appendBubbleToStream(msg, bubbleHandlers);

      if (document.visibilityState === 'visible') {
        rtc.sendReadAck([pkt.id]);
      } else {
        unreadIncomingIds.add(pkt.id);
      }
    },
    onIncomingFile: async (pkt) => {
      const isLargeRamOnly = (pkt.size || 0) > LARGE_FILE_THRESHOLD;
      const msg = {
        id: pkt.id, kind: 'file', name: pkt.name, size: pkt.size,
        mime: pkt.mime, blob: pkt.blob, dir: 'in', ts: pkt.ts, ramOnly: isLargeRamOnly
      };

      if (isLargeRamOnly) {
        ramOnlyMessages.push(msg);
      } else {
        await saveMessageRecord(msg);
      }

      appendBubbleToStream(msg, bubbleHandlers);
      if (document.visibilityState === 'visible') {
        rtc.sendReadAck([pkt.id]);
      } else {
        unreadIncomingIds.add(pkt.id);
      }
    },
    onMessageDelivered: async (msgId) => {
      await updateMessageTick(msgId, 2);
      setBubbleTickUI(msgId, 2);
    },
    onMessagesRead: async (msgIds) => {
      await markOutgoingRead(msgIds);
      if (Array.isArray(msgIds)) {
        msgIds.forEach((id) => setBubbleTickUI(id, 3));
      }
    },
    onPinError: () => {
      showToast('PIN mismatch');
    },
    onIncomingCall: (callerDevId, callObj) => {
      incomingCall = callObj;
      const wantVideo = callObj.metadata?.video !== false;
      const partner = getPartner();
      document.getElementById('incomingCallerName').textContent = partner?.name || callerDevId;
      document.getElementById('incomingCallMode').textContent = wantVideo ? 'Video Call' : 'Voice Call';
      document.getElementById('incomingCallBanner').style.display = 'flex';
      startRingtone();
    },
    onCallSignal: (action) => {
      if (action === 'end' || action === 'decline') {
        cleanupCallUI(false);
        showToast(action === 'decline' ? 'Declined' : 'Call ended');
      }
    }
  });

  rtc.start();
  setupUIEvents();
  setupVoiceMic();

  if (getPartner()) {
    showChatScreen();
  } else {
    showConnectScreen();
  }
}

function showConnectScreen() {
  document.getElementById('chatScreen').classList.add('hidden');
  document.getElementById('connectScreen').classList.remove('hidden');
}

async function showChatScreen() {
  const partner = getPartner();
  if (!partner) {
    showConnectScreen();
    return;
  }

  document.getElementById('connectScreen').classList.add('hidden');
  document.getElementById('chatScreen').classList.remove('hidden');
  updateChatHeader();

  const stream = document.getElementById('chatStream');
  stream.innerHTML = '';

  const diskMsgs = await getAllMessages();
  const merged = [...diskMsgs, ...ramOnlyMessages].sort((a, b) => a.ts - b.ts);
  merged.forEach((m) => appendBubbleToStream(m, bubbleHandlers));

  flushReadReceipts();
  rtc.dialPartner();
}

function updateChatHeader() {
  const partner = getPartner();
  if (!partner) return;
  const isOnline = rtc && rtc.isOnline();
  document.getElementById('chatAvatarLetter').textContent = (partner.name || partner.peerId).charAt(0).toUpperCase();
  document.getElementById('chatPeerName').textContent = partner.name || partner.peerId;
  const sub = document.getElementById('chatPeerSub');
  sub.textContent = isOnline ? 'online' : `${partner.peerId} • offline`;
  sub.className = isOnline ? 'peer-sub online' : 'peer-sub';
  document.getElementById('chatOnlineDot').className = isOnline ? 'status-dot online' : 'status-dot';
}

async function flushQueuedMessages() {
  const diskMsgs = await getAllMessages();
  for (const m of diskMsgs) {
    if (m.dir === 'out' && (m.tick || 1) === 1) {
      if (m.kind === 'text') await rtc.sendEncryptedText(m);
      else if (m.kind === 'file' && m.blob) {
        await rtc.sendEncryptedFile(m, (pct) => setTransferProgressUI(m.id, pct));
      }
    }
  }
  while (pendingSendQueue.length > 0) {
    const item = pendingSendQueue.shift();
    if (item.kind === 'text') await rtc.sendEncryptedText(item);
    else if (item.kind === 'file' && item.blob) {
      await rtc.sendEncryptedFile(item, (pct) => setTransferProgressUI(item.id, pct));
    }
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

function setupUIEvents() {
  const copyMyId = () => {
    navigator.clipboard.writeText(getMyDeviceId());
    showToast(`Copied: ${getMyDeviceId()}`);
  };
  document.getElementById('btnCopySetupId').onclick = copyMyId;
  document.getElementById('btnCopyMyIdMenu').onclick = copyMyId;

  document.getElementById('btnConnectNow').onclick = async () => {
    const name = document.getElementById('inpContactName').value.trim();
    const targetId = document.getElementById('inpTargetDevId').value.trim().toUpperCase();
    const pin = document.getElementById('inpSharedPin').value.trim();

    if (!targetId || pin.length < 4) return showToast('Enter Device ID & 4+ char PIN');
    if (targetId === getMyDeviceId()) return showToast('Cannot pair same ID');

    savePartner({ peerId: targetId, name: name || targetId, pin });
    await showChatScreen();
  };

  const chatDd = document.getElementById('chatDropdown');
  document.getElementById('btnChatMenu').onclick = (e) => {
    e.stopPropagation();
    chatDd.classList.toggle('hidden');
  };
  document.body.onclick = () => chatDd.classList.add('hidden');

  document.getElementById('btnRenameContact').onclick = () => {
    const partner = getPartner();
    if (!partner) return;
    const next = prompt('Rename:', partner.name || partner.peerId);
    if (next && next.trim()) {
      savePartner({ name: next.trim() });
      updateChatHeader();
    }
  };

  document.getElementById('btnCopyMagicInvite').onclick = () => {
    const partner = getPartner();
    if (!partner) return;
    const url = `${location.origin}/?key=${encodeURIComponent(MASTER_ACCESS_CODE)}&add=${encodeURIComponent(getMyDeviceId())}&pin=${encodeURIComponent(partner.pin)}&name=Peer`;
    navigator.clipboard.writeText(url);
    showToast('Pair link copied');
  };

  document.getElementById('btnClearThisChat').onclick = async () => {
    clearAllSelections();
    ramOnlyMessages.length = 0;
    await clearAllMessages();
    document.getElementById('chatStream').innerHTML = '';
    showToast('Chat cleared');
  };

  document.getElementById('btnUnpairContact').onclick = async () => {
    clearAllSelections();
    stopVoiceMic();
    rtc.disconnectPartner();
    ramOnlyMessages.length = 0;
    pendingSendQueue.length = 0;
    await clearAllMessages();
    clearPartner();
    showConnectScreen();
    showToast('Disconnected');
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

  // Calls
  document.getElementById('btnVideoCall').onclick = () => initiateCall(true);
  document.getElementById('btnAudioCall').onclick = () => initiateCall(false);
  document.getElementById('btnAcceptCall').onclick = acceptCall;
  document.getElementById('btnDeclineCall').onclick = declineCall;
  document.getElementById('btnCallHangup').onclick = () => cleanupCallUI(true);

  document.getElementById('btnCallMute').onclick = () => {
    if (!localStream) return;
    isMuted = !isMuted;
    localStream.getAudioTracks().forEach((t) => (t.enabled = !isMuted));
    document.getElementById('svgCallMicOn').classList.toggle('hidden', isMuted);
    document.getElementById('svgCallMicOff').classList.toggle('hidden', !isMuted);
  };

  document.getElementById('btnCallVideoToggle').onclick = () => {
    if (!localStream) return;
    const tracks = localStream.getVideoTracks();
    if (!tracks.length) return;
    isCamOff = !isCamOff;
    tracks.forEach((t) => (t.enabled = !isCamOff));
    document.getElementById('localVideo').style.display = isCamOff ? 'none' : 'block';
    document.getElementById('svgCallCamOn').classList.toggle('hidden', isCamOff);
    document.getElementById('svgCallCamOff').classList.toggle('hidden', !isCamOff);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopVoiceMic();
    else if (document.visibilityState === 'visible') flushReadReceipts();
  });
}

async function sendTextMessage(keepKeyboardOpen = true) {
  stopVoiceMic();
  if (!getPartner()) return;
  const inp = document.getElementById('msgInput');
  const text = inp.value.trim();
  if (!text) return;

  inp.value = '';
  voiceBuffer = '';
  updateFabIcon();
  if (keepKeyboardOpen) inp.focus();

  const msg = {
    id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'text', text, dir: 'out', ts: Date.now(), tick: 1
  };

  await saveMessageRecord(msg);
  appendBubbleToStream(msg, bubbleHandlers);

  const sent = await rtc.sendEncryptedText(msg);
  if (!sent) pendingSendQueue.push(msg);
}

async function sendFileMessage(file) {
  if (!getPartner()) return;
  const mime = file.type || 'application/octet-stream';
  const isLargeRamOnly = file.size > LARGE_FILE_THRESHOLD;

  const msg = {
    id: `f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'file', name: file.name, size: file.size,
    mime, blob: file, dir: 'out', ts: Date.now(), tick: 1, ramOnly: isLargeRamOnly
  };

  if (isLargeRamOnly) {
    ramOnlyMessages.push(msg);
  } else {
    await saveMessageRecord(msg);
  }

  appendBubbleToStream(msg, bubbleHandlers);

  const sent = await rtc.sendEncryptedFile(msg, (pct) => {
    setTransferProgressUI(msg.id, pct);
  });

  if (!sent) {
    pendingSendQueue.push(msg);
    showToast('Queued until online');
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

function playFallbackBeep() {
  if (ringTimer) return;
  const play = () => {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.setValueAtTime(540, audioCtx.currentTime);
      osc.frequency.setValueAtTime(680, audioCtx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(); osc.stop(audioCtx.currentTime + 0.5);
    } catch (_) {}
  };
  play();
  ringTimer = setInterval(play, 2200);
}

function startRingtone() {
  stopRingtone();
  const audioEl = document.getElementById('ringtoneAudio');
  if (audioEl) {
    audioEl.currentTime = 0;
    audioEl.play().catch(() => playFallbackBeep());
  } else {
    playFallbackBeep();
  }
}

function stopRingtone() {
  const audioEl = document.getElementById('ringtoneAudio');
  if (audioEl) {
    audioEl.pause();
    audioEl.currentTime = 0;
  }
  if (ringTimer) { clearInterval(ringTimer); ringTimer = null; }
}

function startCallTimer() {
  clearInterval(callDurationTimer);
  callSeconds = 0;
  callDurationTimer = setInterval(() => {
    callSeconds++;
    const mins = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const secs = String(callSeconds % 60).padStart(2, '0');
    document.getElementById('callTimerLabel').textContent = `${mins}:${secs}`;
  }, 1000);
}

async function initiateCall(withVideo) {
  if (!rtc.isOnline()) return showToast('Device offline');
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: withVideo });
  } catch (_) {
    if (withVideo) {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      withVideo = false;
    } else return showToast('Mic permission required');
  }
  openCallOverlay(withVideo, 'Ringing...');
  const call = rtc.startMediaCall(localStream, withVideo);
  if (call) bindCallStream(call);
}

async function acceptCall() {
  stopRingtone();
  document.getElementById('incomingCallBanner').style.display = 'none';
  if (!incomingCall) return;
  const wantVideo = incomingCall.metadata?.video !== false;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: wantVideo });
    openCallOverlay(wantVideo, 'Connected');
    incomingCall.answer(localStream);
    bindCallStream(incomingCall);
    incomingCall = null;
  } catch (_) {
    declineCall();
  }
}

function declineCall() {
  stopRingtone();
  document.getElementById('incomingCallBanner').style.display = 'none';
  if (incomingCall) {
    rtc.sendCallControl('decline');
    try { incomingCall.close(); } catch (_) {}
    incomingCall = null;
  }
}

function openCallOverlay(withVideo, label) {
  const partner = getPartner();
  document.getElementById('callPeerLabel').textContent = partner?.name || 'Call';
  document.getElementById('callTimerLabel').textContent = label;
  document.getElementById('localVideo').srcObject = localStream;
  document.getElementById('localVideo').style.display = withVideo ? 'block' : 'none';
  document.getElementById('callAvatarCenter').style.display = withVideo ? 'none' : 'block';
  document.getElementById('callOverlay').classList.remove('hidden');
}

function bindCallStream(call) {
  activeCall = call;
  call.on('stream', (remote) => {
    document.getElementById('remoteVideo').srcObject = remote;
    const hasVid = remote.getVideoTracks().length > 0;
    document.getElementById('callAvatarCenter').style.display = hasVid ? 'none' : 'block';
    startCallTimer();
  });
  call.on('close', () => cleanupCallUI(false));
  call.on('error', () => cleanupCallUI(false));
}

function cleanupCallUI(notifyRemote) {
  stopRingtone();
  clearInterval(callDurationTimer);
  if (notifyRemote) rtc.sendCallControl('end');
  if (activeCall) { try { activeCall.close(); } catch (_) {} activeCall = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  isMuted = false;
  isCamOff = false;
  document.getElementById('svgCallMicOn').classList.remove('hidden');
  document.getElementById('svgCallMicOff').classList.add('hidden');
  document.getElementById('svgCallCamOn').classList.remove('hidden');
  document.getElementById('svgCallCamOff').classList.add('hidden');
  document.getElementById('remoteVideo').srcObject = null;
  document.getElementById('callOverlay').classList.add('hidden');
}

const DB_NAME = 'VoxaSingleDB_v3';
const STORE_MSGS = 'messages';
const MAX_CACHE_BYTES = 100 * 1024 * 1024; // 100 MB Rolling Cap
const MAX_LOCAL_FILE_BYTES = 20 * 1024 * 1024; // > 20 MB RAM-only (auto-deleted on browser close)
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 Days

const PARTNER_KEY = 'voxa_single_partner_v3';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_MSGS)) {
        const store = db.createObjectStore(STORE_MSGS, { keyPath: 'id' });
        store.createIndex('ts', 'ts', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Single paired partner { peerId, name, pin }
export function getPartner() {
  try {
    return JSON.parse(localStorage.getItem(PARTNER_KEY) || 'null');
  } catch (_) {
    return null;
  }
}

export function savePartner(data) {
  const prev = getPartner() || {};
  const next = { ...prev, ...data };
  localStorage.setItem(PARTNER_KEY, JSON.stringify(next));
  return next;
}

export function clearPartner() {
  localStorage.removeItem(PARTNER_KEY);
}

// Save <= 20MB items to IndexedDB; > 20MB stays in RAM only
export async function saveMessageRecord(record) {
  const byteSize = record.blob ? record.blob.size : (record.text ? record.text.length * 2 : 128);
  if (record.kind === 'file' && byteSize > MAX_LOCAL_FILE_BYTES) {
    return false;
  }

  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  tx.objectStore(STORE_MSGS).put({ ...record, byteSize });
  await new Promise((res) => (tx.oncomplete = res));
  await enforceRetentionAndCap();
  return true;
}

export async function updateMessageTick(msgId, newTick) {
  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  const store = tx.objectStore(STORE_MSGS);
  const req = store.get(msgId);
  req.onsuccess = () => {
    const item = req.result;
    if (item && (item.tick || 1) < newTick) {
      item.tick = newTick;
      store.put(item);
    }
  };
}

export async function markOutgoingRead(msgIds = null) {
  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  const store = tx.objectStore(STORE_MSGS);
  const req = store.openCursor();
  req.onsuccess = (e) => {
    const cursor = e.target.result;
    if (!cursor) return;
    const m = cursor.value;
    if (m.dir === 'out' && (m.tick || 1) < 3 && (!msgIds || msgIds.includes(m.id))) {
      m.tick = 3;
      cursor.update(m);
    }
    cursor.continue();
  };
}

export async function getAllMessages() {
  await enforceRetentionAndCap();
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_MSGS, 'readonly');
    const req = tx.objectStore(STORE_MSGS).getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.ts - b.ts));
  });
}

export async function clearAllMessages() {
  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  tx.objectStore(STORE_MSGS).clear();
  await new Promise((res) => (tx.oncomplete = res));
}

export async function enforceRetentionAndCap() {
  const cutoffTs = Date.now() - RETENTION_MS;
  const db = await openDb();

  const allItems = await new Promise((resolve) => {
    const tx = db.transaction(STORE_MSGS, 'readonly');
    const req = tx.objectStore(STORE_MSGS).getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.ts - b.ts));
  });

  let totalBytes = 0;
  const toDeleteIds = [];

  for (const item of allItems) {
    if (item.ts < cutoffTs) {
      toDeleteIds.push(item.id);
    } else {
      totalBytes += item.byteSize || 128;
    }
  }

  for (const item of allItems) {
    if (totalBytes <= MAX_CACHE_BYTES) break;
    if (!toDeleteIds.includes(item.id)) {
      toDeleteIds.push(item.id);
      totalBytes -= item.byteSize || 128;
    }
  }

  if (toDeleteIds.length > 0) {
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    const store = tx.objectStore(STORE_MSGS);
    toDeleteIds.forEach((id) => store.delete(id));
  }
  return Math.max(0, totalBytes);
}

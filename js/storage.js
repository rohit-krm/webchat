const DB_NAME = 'VoxaIndexedDB_v2';
const STORE_MSGS = 'messages';
const MAX_CACHE_BYTES = 100 * 1024 * 1024; // 100 MB Rolling Cap
const MAX_LOCAL_FILE_BYTES = 20 * 1024 * 1024; // > 20 MB RAM-only (never saved to disk)
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 Days Retention

const CONTACTS_KEY = 'voxa_contacts_v2';
const FOCUSED_PEER_KEY = 'voxa_focused_peer_v2';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_MSGS)) {
        const store = db.createObjectStore(STORE_MSGS, { keyPath: 'id' });
        store.createIndex('peerId', 'peerId', { unique: false });
        store.createIndex('ts', 'ts', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function getFocusedPeerId() {
  const saved = localStorage.getItem(FOCUSED_PEER_KEY);
  const contacts = getContacts();
  if (saved && contacts[saved]) return saved;
  const first = Object.keys(contacts)[0] || '';
  if (first) setFocusedPeerId(first);
  return first;
}

export function setFocusedPeerId(peerId) {
  if (peerId) localStorage.setItem(FOCUSED_PEER_KEY, peerId);
  else localStorage.removeItem(FOCUSED_PEER_KEY);
}

export function getContacts() {
  return JSON.parse(localStorage.getItem(CONTACTS_KEY) || '{}');
}

export function saveContact(peerId, data) {
  const all = getContacts();
  all[peerId] = { ...(all[peerId] || {}), peerId, ...data };
  localStorage.setItem(CONTACTS_KEY, JSON.stringify(all));
  if (!localStorage.getItem(FOCUSED_PEER_KEY)) {
    setFocusedPeerId(peerId);
  }
  return all[peerId];
}

export function removeContact(peerId) {
  const all = getContacts();
  delete all[peerId];
  localStorage.setItem(CONTACTS_KEY, JSON.stringify(all));
  if (localStorage.getItem(FOCUSED_PEER_KEY) === peerId) {
    const nextPeer = Object.keys(all)[0] || '';
    setFocusedPeerId(nextPeer);
  }
}

// Saves <= 20MB items to IndexedDB; > 20MB stays in RAM until browser/tab closes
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

export async function markOutgoingReadForPeer(peerId, msgIds = null) {
  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  const store = tx.objectStore(STORE_MSGS);
  const idx = store.index('peerId').openCursor(IDBKeyRange.only(peerId));
  idx.onsuccess = (e) => {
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

export async function getMessagesForPeer(peerId) {
  await enforceRetentionAndCap();
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_MSGS, 'readonly');
    const req = tx.objectStore(STORE_MSGS).index('peerId').getAll(IDBKeyRange.only(peerId));
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.ts - b.ts));
  });
}

export async function clearMessagesForPeer(peerId) {
  const db = await openDb();
  const tx = db.transaction(STORE_MSGS, 'readwrite');
  const store = tx.objectStore(STORE_MSGS);
  const idx = store.index('peerId').openCursor(IDBKeyRange.only(peerId));
  idx.onsuccess = (e) => {
    const cursor = e.target.result;
    if (!cursor) return;
    cursor.delete();
    cursor.continue();
  };
}

// Auto-delete > 30 days & rolling delete oldest items if total > 100MB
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

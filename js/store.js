/**
 * What the app remembers, in the browser's IndexedDB on this device:
 *   sessions  one record per listening session (the species heard and when)
 *   clips     for each species of a session, the three seconds where it was clearest (WAV)
 */
const DB_NAME = 'bird-listener';
let dbPromise = null;

function open() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('sessions', { keyPath: 'id' });
      db.createObjectStore('clips');   // key: "<session id>:<label index>"
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = t.onabort = () => reject(t.error);
    result = fn(t);
  });
}

const request = req => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export const store = {
  saveSession(session) {
    return tx(['sessions'], 'readwrite', t => { t.objectStore('sessions').put(session); });
  },

  async getSession(id) {
    const db = await open();
    return request(db.transaction('sessions').objectStore('sessions').get(id));
  },

  /** All sessions, newest first. */
  async listSessions() {
    const db = await open();
    const all = await request(db.transaction('sessions').objectStore('sessions').getAll());
    return all.sort((a, b) => b.startedAt - a.startedAt);
  },

  saveClip(sessionId, index, wav) {
    return tx(['clips'], 'readwrite', t => { t.objectStore('clips').put(wav, `${sessionId}:${index}`); });
  },

  async getClip(sessionId, index) {
    const db = await open();
    return request(db.transaction('clips').objectStore('clips').get(`${sessionId}:${index}`));
  },

  deleteSession(id) {
    return tx(['sessions', 'clips'], 'readwrite', t => {
      t.objectStore('sessions').delete(id);
      // Keys "<id>:" ... "<id>:\uffff" are this session's clips
      t.objectStore('clips').delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
    });
  },
};

/** 16-bit mono WAV of float samples. */
export function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE');
  text(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, samples.length * 2, true);
  // Quiet recordings are raised so the call can be heard, loud ones left alone
  let peak = 0;
  for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
  const gain = peak > 0 ? Math.min(20, Math.max(1, 0.7 / peak)) : 1;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] * gain));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

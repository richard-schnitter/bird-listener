/**
 * Groups: people who see each other's sessions.
 *
 * A group lives in Cloud Firestore, reached over its REST interface (no SDK):
 *   groups/<code>                     the group's name
 *   groups/<code>/sessions/<id>       one shared session (who, when, where, species)
 *   groups/<code>/clips/<id>_<index>  the 3-second clip of one species (WAV)
 * There are no accounts: the code in the invite link is the key, and each phone
 * has a random id and the name its owner typed.
 */
import { FIREBASE } from './config.js';
import { bouts } from './session.js';
import { store } from './store.js';

const BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE.projectId}/databases/(default)/documents`;
const LS_ME = 'bird-listener-me', LS_GROUP = 'bird-listener-group';

export class CloudError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }   // kind: offline | gone | failed
}

/* ---------------- Firestore's value format ---------------- */

class Bytes { constructor(base64) { this.base64 = base64; } }

function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Bytes) return { bytesValue: v.base64 };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  return { mapValue: { fields: encFields(v) } };
}
const encFields = obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => [k, enc(v)]));

function dec(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('bytesValue' in v) return new Bytes(v.bytesValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(dec);
  if ('mapValue' in v) return decFields(v.mapValue.fields);
  return null;
}
const decFields = fields => Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, dec(v)]));

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(base64) {
  const s = atob(base64), bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes.buffer;
}

/** One request. A missing document is `null`; anything else that fails throws a CloudError. */
async function call(method, path, { query = [], fields } = {}) {
  const q = query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  let res;
  try {
    res = await fetch(`${BASE}/${path}${q ? `?${q}` : ''}`, {
      method,
      headers: fields ? { 'Content-Type': 'application/json' } : undefined,
      body: fields ? JSON.stringify({ fields: encFields(fields) }) : undefined,
    });
  } catch {
    throw new CloudError('offline', 'The group could not be reached. Check the internet connection and try again.');
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.json().then(j => j.error?.message, () => '') || `error ${res.status}`;
    // A change to a document that is no longer there
    if (res.status === 400 && /precondition/i.test(detail) || res.status === 409) throw new CloudError('gone', 'That is no longer in the group.');
    throw new CloudError('failed', `The group's database refused that (${detail}).`);
  }
  return res.json();
}

/* ---------------- who I am, and my group ---------------- */

const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const randomCode = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

/** A shared session as a record the rest of the app reads like one of its own. */
function toRecord(doc) {
  const d = decFields(doc.fields), species = {};
  for (const s of Object.values(d.species || {})) {
    const pairs = [], times = [];
    for (let i = 0; i + 1 < (s.bouts || []).length; i += 2) {
      pairs.push([s.bouts[i], s.bouts[i + 1]]);
      times.push(s.bouts[i]);
      if (s.bouts[i + 1] !== s.bouts[i]) times.push(s.bouts[i + 1]);
    }
    if (!times.length) continue;
    species[s.i] = {
      index: s.i, sci: s.sci, name: s.en, en: s.en, group: s.group,
      credit: s.credit?.length ? s.credit.map(c => c || null) : null,
      best: s.best, bouts: pairs, times,
      clipAt: s.clip ? pairs[0][0] : null,
      removed: s.removed || null,
    };
  }
  const spot = typeof d.lat === 'number' ? { lat: d.lat, lon: d.lon, acc: d.acc ?? null } : null;
  return {
    id: doc.name.split('/').pop(),
    remote: true,
    owner: { id: d.owner, name: d.ownerName },
    startedAt: d.startedAt,
    endedAt: d.startedAt + d.seconds * 1000,
    plannedSeconds: d.planned ?? null,
    source: 'mic',
    status: d.status || 'done',
    audioSeconds: d.seconds,
    location: spot,
    spot,
    species,
  };
}

/** One of this phone's sessions as the fields of a shared one. */
function toFields(record, me, seconds) {
  const species = {};
  for (const s of Object.values(record.species)) {
    species[`s${s.index}`] = {
      i: s.index, sci: s.sci, en: s.en || s.name, group: s.group,
      best: Math.round(s.best * 1000) / 1000,
      bouts: (s.bouts || bouts(s.times)).flat(),
      clip: s.clipAt != null && s.group !== 'Sound',
      credit: s.credit ? s.credit.map(c => c || '') : undefined,
      removed: s.removed || undefined,
    };
  }
  const spot = record.spot || record.location;
  return {
    owner: me.id, ownerName: me.name,
    startedAt: record.startedAt,
    seconds: Math.round(seconds),
    planned: record.plannedSeconds ?? undefined,
    status: record.status,
    lat: spot?.lat, lon: spot?.lon, acc: record.spot?.acc ?? undefined,
    updatedAt: Date.now(),
    species,
  };
}

export const cloud = {
  /** False when no database is set up (js/config.js): then there are no groups. */
  available: !!FIREBASE.projectId,

  /** This phone: { id, name }. The name is empty until its owner has typed one. */
  me() {
    let me = read(LS_ME);
    if (!me?.id) {
      me = { id: randomCode(16), name: '' };
      localStorage.setItem(LS_ME, JSON.stringify(me));
    }
    return me;
  },

  setName(name) {
    localStorage.setItem(LS_ME, JSON.stringify({ ...this.me(), name: name.trim().slice(0, 40) }));
  },

  /** The group this phone is in: { code, name }, or null. */
  group() {
    if (!this.available) return null;
    const g = read(LS_GROUP);
    return g?.code ? g : null;
  },

  inviteLink() {
    return `${location.origin}${location.pathname}#join-${this.group().code}`;
  },

  async createGroup(name) {
    const code = randomCode(24), me = this.me();
    await call('PATCH', `groups/${code}`, {
      query: [['currentDocument.exists', 'false']],
      fields: { name: name.trim().slice(0, 60), createdAt: Date.now(), createdBy: me.name || 'Someone' },
    });
    localStorage.setItem(LS_GROUP, JSON.stringify({ code, name: name.trim().slice(0, 60) }));
  },

  /** The name of the group an invite code belongs to, or null if there is none. */
  async peekGroup(code) {
    if (!/^[a-z0-9]{24}$/.test(code)) return null;
    const doc = await call('GET', `groups/${code}`);
    return doc ? decFields(doc.fields).name : null;
  },

  joinGroup(code, name) {
    localStorage.setItem(LS_GROUP, JSON.stringify({ code, name }));
    this.sessions = null;
  },

  leaveGroup() {
    localStorage.removeItem(LS_GROUP);
    this.sessions = null;
  },

  /** The group's sessions as last fetched (newest first), or null before the first fetch. */
  sessions: null,

  /** Fetch the group's sessions. */
  async refresh() {
    const g = this.group();
    if (!g) { this.sessions = null; return null; }
    const out = [];
    let token = '';
    do {
      const query = [['pageSize', '300'], ['orderBy', 'startedAt desc']];
      if (token) query.push(['pageToken', token]);
      const page = await call('GET', `groups/${g.code}/sessions`, { query });
      for (const doc of page?.documents || []) out.push(toRecord(doc));
      token = page?.nextPageToken || '';
    } while (token && out.length < 1500);
    if (this.group()?.code === g.code) this.sessions = out;
    return out;
  },

  /** A shared session by id, from the last fetch or straight from the group. */
  async session(id) {
    const g = this.group();
    if (!g) return null;
    const doc = await call('GET', `groups/${g.code}/sessions/${id}`);
    const record = doc ? toRecord(doc) : null;
    if (this.sessions) {
      const at = this.sessions.findIndex(r => r.id === id);
      if (record && at >= 0) this.sessions[at] = record;
      else if (record) this.sessions.unshift(record);
      else if (at >= 0) this.sessions.splice(at, 1);
    }
    return record;
  },

  /**
   * Put one of this phone's sessions in the group: its record, then the clips.
   * @param {(done: number, total: number) => void} [onProgress] clips sent so far
   */
  async share(record, seconds, onProgress) {
    const g = this.group(), me = this.me();
    await call('PATCH', `groups/${g.code}/sessions/${record.id}`, { fields: toFields(record, me, seconds) });
    const clips = Object.values(record.species).filter(s => s.clipAt != null && s.group !== 'Sound');
    let done = 0;
    for (const s of clips) {
      const wav = await store.getClip(record.id, s.index).catch(() => null);
      if (wav) await call('PATCH', `groups/${g.code}/clips/${record.id}_${s.index}`, { fields: { wav: new Bytes(toBase64(wav)) } });
      onProgress?.(++done, clips.length);
    }
    this.sessions = null;
    return g.code;
  },

  /** Take a session out of the group again, clips and all. */
  async unshare(record, code = this.group()?.code) {
    if (!code) return;
    await call('DELETE', `groups/${code}/sessions/${record.id}`);
    for (const s of Object.values(record.species)) {
      if (s.clipAt != null && s.group !== 'Sound') await call('DELETE', `groups/${code}/clips/${record.id}_${s.index}`).catch(() => {});
    }
    this.sessions = null;
  },

  /**
   * Mark one species of a shared session as wrongly named (`removed` = who and when),
   * or put it back (`removed` = null). Only that mark changes, so two people can
   * correct the same session at once.
   */
  async setRemoved(sessionId, index, removed) {
    const g = this.group();
    await call('PATCH', `groups/${g.code}/sessions/${sessionId}`, {
      query: [
        ['currentDocument.exists', 'true'],
        ['updateMask.fieldPaths', `species.s${index}.removed`],
        ['updateMask.fieldPaths', 'updatedAt'],
      ],
      fields: { updatedAt: Date.now(), species: { [`s${index}`]: removed ? { removed } : {} } },
    });
    const kept = this.sessions?.find(r => r.id === sessionId)?.species[index];
    if (kept) kept.removed = removed;
  },

  /** The clip of one species of a shared session: an ArrayBuffer (WAV), or null. */
  async clip(sessionId, index) {
    const g = this.group();
    if (!g) return null;
    const doc = await call('GET', `groups/${g.code}/clips/${sessionId}_${index}`);
    const wav = doc && decFields(doc.fields).wav;
    return wav instanceof Bytes ? fromBase64(wav.base64) : null;
  },
};

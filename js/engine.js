/**
 * The bird-ID engine: downloads the BirdNET models once (kept in the browser, so
 * the app works offline afterwards), runs them in a worker, and knows the species.
 *
 *   await engine.load(onProgress)         models + labels, ready to score
 *   await engine.score(audio32k)          Float32Array, one score per label
 *   await engine.locate(lat, lon, date)   how likely each species is here, this week
 */
import { abundantFrom, geoWeek } from './post-process.js';

export const SR = 32000;                 // the model's sample rate
const MODELS = new URL('../models/', import.meta.url);
const VENDOR = new URL('../vendor/onnxruntime-web/', import.meta.url);
const CACHE_NAME = 'bird-listener-models-v1';

/* ---------------- assets, kept in Cache Storage ---------------- */

const assetUrl = entry => `${new URL(entry.path, MODELS).href}?v=${entry.sha256.slice(0, 12)}`;

async function openCache() {
  try { return 'caches' in self ? await caches.open(CACHE_NAME) : null; } catch { return null; }
}

let manifestPromise = null;
export function getManifest() {
  manifestPromise ||= (async () => {
    const url = new URL('manifest.json', MODELS).href;
    const cache = await openCache();
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await cache?.put(url, res.clone()).catch(() => {});
      return await res.json();
    } catch (err) {
      const kept = await cache?.match(url);   // offline: the manifest of the last visit
      if (kept) return kept.json();
      throw new Error(`The bird model is not on this server yet (${err.message})`);
    }
  })();
  manifestPromise.catch(() => { manifestPromise = null; });
  return manifestPromise;
}

export async function isCached(entry) {
  const cache = await openCache();
  return !!(cache && await cache.match(assetUrl(entry)));
}

/** The bytes of one asset, from the cache or the network (then kept). onProgress(bytesLoaded). */
async function fetchAsset(entry, onProgress) {
  const url = assetUrl(entry), cache = await openCache();
  const kept = await cache?.match(url);
  if (kept) {
    const buf = await kept.arrayBuffer();
    if (buf.byteLength === entry.size) { onProgress?.(buf.byteLength); return buf; }
    await cache.delete(url);   // a broken copy
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${entry.path}: HTTP ${res.status}`);
  let buf;
  if (res.body && onProgress) {
    const reader = res.body.getReader(), parts = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      onProgress(loaded);
    }
    const all = new Uint8Array(loaded);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    buf = all.buffer;
  } else {
    buf = await res.arrayBuffer();
  }
  if (buf.byteLength !== entry.size) throw new Error(`${entry.path}: incomplete download`);
  // A copy for the cache: the caller may hand its buffer to the worker
  await cache?.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })).catch(() => {});
  onProgress?.(buf.byteLength);
  return buf;
}

const fetchJson = async entry => JSON.parse(new TextDecoder().decode(await fetchAsset(entry)));

/* ---------------- the worker ---------------- */

class Rpc {
  constructor() {
    this.worker = new Worker(new URL('./ort-worker.js', import.meta.url), { type: 'module' });
    this.pending = new Map();
    this.nextId = 1;
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      if (data.error) p.reject(new Error(data.error)); else p.resolve(data);
    };
    this.worker.onerror = e => {
      const err = new Error(e.message || 'The bird model stopped working (the device may be out of memory)');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  call(type, msg = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...msg }, transfer);
    });
  }
}

/* ---------------- the engine ---------------- */

/** The name list that fits the browser's language, e.g. "de", "pt_PT"; null for English. */
function pickLanguage(available) {
  for (const tag of navigator.languages || [navigator.language || 'en']) {
    const [base, region] = tag.split('-');
    if (base === 'en') return null;
    const exact = [`${base}_${region}`, `${base}-${region}`, base].find(l => available.includes(l));
    if (exact) return exact;
    const near = available.find(l => l.split(/[-_]/)[0] === base);
    if (near) return near;
  }
  return null;
}

class Engine {
  constructor() {
    this.loading = null;
    this.ready = false;
    this.species = null;   // { count, sci[], en[], names[], cls: Uint8Array, classes[], factor, credits }
  }

  /** Whether the models are already on this device (then load() needs no download). */
  async downloaded() {
    try {
      const m = await getManifest();
      return (await isCached(m.v3.model)) && (await isCached(m.geo.model));
    } catch { return false; }
  }

  /** Megabytes to download, for the button's label. */
  async downloadSize() {
    const m = await getManifest();
    return Math.round((m.v3.model.size + m.geo.model.size) / 1048576);
  }

  /** onProgress({ loaded, total }) in bytes while downloading; then { starting: true }. */
  load(onProgress) {
    this.loading ||= (async () => {
      const m = await getManifest();
      const total = m.v3.model.size + m.geo.model.size;
      let a = 0, b = 0;
      const report = () => onProgress?.({ loaded: a + b, total });

      const [table, credits, geoIndex] = await Promise.all([
        fetchJson(m.v3.labels),
        fetchJson(m.v3.credits).catch(() => null),
        fetchJson(m.geo.index),
      ]);
      const lang = pickLanguage(Object.keys(m.v3.names || {}));
      const local = lang ? await fetchJson(m.v3.names[lang]).catch(() => null) : null;
      const en = table.species.map(s => s[1]);
      const factor = new Float32Array(table.species.length).fill(1);
      for (const [i, f] of table.blacklist || []) factor[i] = f;
      this.species = {
        count: table.species.length,
        classes: table.classes,
        sound: table.classes.indexOf('Sound'),
        bird: table.classes.indexOf('Aves'),
        sci: table.species.map(s => s[0]),
        en,
        names: local ? local.map((n, i) => n || en[i]) : en,
        cls: Uint8Array.from(table.species, s => s[2]),
        factor,
        credits,
      };
      this.geoIndex = geoIndex;

      const v3 = await fetchAsset(m.v3.model, n => { a = n; report(); });
      const geo = await fetchAsset(m.geo.model, n => { b = n; report(); });
      onProgress?.({ starting: true });

      this.rpc = new Rpc();
      await this.rpc.call('init', { ortModule: new URL('ort.wasm.min.mjs', VENDOR).href, wasmPaths: VENDOR.href });
      await this.rpc.call('load', { name: 'v3', model: v3, input: m.v3.input, output: m.v3.output }, [v3]);
      await this.rpc.call('load', { name: 'geo', model: geo, input: m.geo.input, output: m.geo.output, sessionConfig: m.geo.sessionConfig }, [geo]);
      this.ready = true;
    })();
    this.loading.catch(() => { this.loading = null; });
    return this.loading;
  }

  /** One score per label for a clip of 32 kHz audio (3 s as a rule). The audio is given up. */
  async score(audio) {
    const r = await this.rpc.call('run', { name: 'v3', data: audio, dims: [1, audio.length] }, [audio.buffer]);
    return r.scores;
  }

  /**
   * How often each species is met at a place in the week of `date`:
   * { scores: Float32Array by label (NaN: unknown to the geomodel), neutral }.
   */
  async locate(lat, lon, date = new Date()) {
    const r = await this.rpc.call('run', { name: 'geo', data: Float32Array.from([lat, lon, geoWeek(date)]), dims: [1, 3] });
    const scores = new Float32Array(this.species.count).fill(NaN), own = [];
    this.geoIndex.forEach((label, k) => {
      if (label < 0) return;
      scores[label] = r.scores[k];
      own.push(r.scores[k]);
    });
    return { scores, neutral: abundantFrom(own) };
  }

  /** The sample recording's bytes, for trying the app without a microphone. */
  async sample() {
    return fetchAsset((await getManifest()).sample.file);
  }
}

export const engine = new Engine();

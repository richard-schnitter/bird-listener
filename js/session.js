/**
 * One listening session: takes 32 kHz audio (from the microphone as it arrives,
 * or a whole file), runs BirdNET on 3-second windows, and keeps a record of
 * which species were heard, when, and how clearly, with a short clip of each.
 *
 * The scoring follows BirdNET Live (post-process.js): scores are pooled over the
 * last windows, a new species needs support in two of them, and with a location
 * unlikely species need a clearer sound.
 */
import { engine, SR } from './engine.js';
import { Pooler, DEFAULT_THRESHOLD, adaptiveGeoFilter } from './post-process.js';
import { store, encodeWav } from './store.js';

const WINDOW = 3 * SR;
const LIVE_HOP = SR;             // live: a window every second, if the phone keeps up
const FILE_HOP = 1.5 * SR;       // files: windows overlap by half
const RING_SECONDS = 20;
const MAX_ERRORS = 5;            // in a row: the model is gone (out of memory, most likely)

export class Session {
  /**
   * @param {{ plannedSeconds?: number, source: 'mic'|'file', fileName?: string,
   *           location?: {lat:number, lon:number}|null, geo?: object|null }} opts
   */
  constructor({ plannedSeconds = null, source, fileName = null, location = null, spot = null, geo = null }) {
    this.record = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      startedAt: Date.now(),
      endedAt: null,
      plannedSeconds,
      source,
      fileName,
      location,                // rounded to about a kilometre: what the species filter used
      spot,                    // { lat, lon, acc }: where the phone was, for the map
      status: 'running',       // running | done | stopped | interrupted | failed
      audioSeconds: 0,
      windows: 0,
      interruptions: 0,
      species: {},             // by label index
    };
    this.geo = geo;
    this.threshold = DEFAULT_THRESHOLD;
    this.pooler = new Pooler();
    this.onUpdate = null;      // (record) => void, after each window
    this.onFailed = null;      // (error) => void, when the model keeps failing
    this.closed = false;
    this.errors = 0;
    // live audio
    this.ring = null;
    this.written = 0;
    this.nextEnd = WINDOW;
    this.busy = false;
  }

  /* ---------------- one window ---------------- */

  /** Score the 3 s window that starts `t` seconds into the session, and note what it holds. */
  async analyse(audio, t) {
    const clip = audio.slice();          // the engine takes `audio` away
    const scores = await engine.score(audio);
    if (this.closed) return;
    const sp = engine.species, g = this.geo;
    const isSound = i => sp.cls[i] === sp.sound;

    let found = this.pooler.push(scores, t, { threshold: this.threshold, multipliers: sp.factor });
    if (g) {
      found = adaptiveGeoFilter(found, i => (Number.isNaN(g.scores[i]) ? undefined : g.scores[i]), g.neutral, this.threshold, isSound);
      found = found.filter(d => isSound(d.index) || !Number.isNaN(g.scores[d.index]));
    }

    const at = Math.round(t * 10) / 10;
    this.record.windows++;
    for (const d of found) {
      const i = d.index;
      const rec = this.record.species[i] ||= {
        index: i,
        sci: sp.sci[i],
        name: sp.names[i],
        en: sp.en[i],
        group: sp.classes[sp.cls[i]],
        credit: sp.credits?.[i] || null,
        best: 0,
        times: [],              // seconds into the session, one per window it was in
        clipScore: 0,
        clipAt: null,
      };
      if (rec.times[rec.times.length - 1] !== at) rec.times.push(at);
      if (d.confidence > rec.best) rec.best = d.confidence;
      // Keep the window where this species was clearest (never for voices, engines and
      // the like: only animals are recorded)
      const own = scores[i] * sp.factor[i];
      if (!isSound(i) && own > rec.clipScore) {
        rec.clipScore = own;
        rec.clipAt = at;
        store.saveClip(this.record.id, i, encodeWav(clip, SR)).catch(() => {});
      }
    }
    this.onUpdate?.(this.record);
  }

  /* ---------------- live audio ---------------- */

  /** Microphone audio at 32 kHz, as it arrives. */
  push(pcm) {
    if (this.closed) return;
    this.ring ||= new Float32Array(RING_SECONDS * SR);
    const n = this.ring.length;
    for (let i = 0, w = this.written % n; i < pcm.length; i++, w = (w + 1) % n) this.ring[w] = pcm[i];
    this.written += pcm.length;
    this.record.audioSeconds = this.written / SR;
    this._pump();
  }

  _pump() {
    if (this.busy || this.closed || this.written < this.nextEnd) return;
    // A phone slower than real time skips to the newest audio instead of falling behind
    if (this.written - this.nextEnd > 2 * LIVE_HOP) this.nextEnd = this.written;
    const end = this.nextEnd, start = end - WINDOW, n = this.ring.length;
    this.nextEnd = end + LIVE_HOP;
    const audio = new Float32Array(WINDOW);
    for (let i = start, k = 0; i < end; i++, k++) audio[k] = this.ring[i % n];

    this.busy = true;
    this.analyse(audio, start / SR).then(() => {
      this.errors = 0;
      this.busy = false;
      this._pump();
    }, err => {
      console.error('BirdNET:', err);
      if (++this.errors >= MAX_ERRORS) { this.onFailed?.(err); return; }
      setTimeout(() => { this.busy = false; this._pump(); }, 2000);
    });
  }

  /* ---------------- a whole file ---------------- */

  /** @param {Float32Array} pcm 32 kHz mono  @param {(done: number) => void} onProgress 0..1 */
  async analyseFile(pcm, onProgress) {
    this.record.audioSeconds = pcm.length / SR;
    for (let start = 0; start < pcm.length && !this.closed; start += FILE_HOP) {
      const part = pcm.subarray(start, Math.min(pcm.length, start + WINDOW));
      if (part.length < SR && start > 0) break;        // less than a second left
      const audio = new Float32Array(WINDOW);
      audio.set(part);
      await this.analyse(audio, start / SR);
      onProgress?.(Math.min(1, (start + WINDOW) / pcm.length));
    }
  }

  /* ---------------- saving ---------------- */

  save() {
    return store.saveSession(this.record).catch(err => console.error('Could not save the session:', err));
  }

  async finish(status) {
    if (this.closed) return;
    this.closed = true;
    this.record.status = status;
    this.record.endedAt = Date.now();
    await this.save();
  }
}

/* ---------------- reading a record ---------------- */

/** Seconds the session covered. */
export function sessionSeconds(record) {
  if (record.source === 'file') return record.audioSeconds;
  const wall = ((record.endedAt || Date.now()) - record.startedAt) / 1000;
  return Math.max(record.audioSeconds || 0, wall);
}

/**
 * The times a species was heard, as bouts [start, end] in seconds: detections
 * less than `gap` seconds apart are one bout of singing.
 */
export function bouts(times, gap = 15) {
  const out = [];
  for (const t of times) {
    const last = out[out.length - 1];
    if (last && t - last[1] <= gap) last[1] = t;
    else out.push([t, t]);
  }
  return out;
}

/**
 * Birds first, the most often heard on top; then the other animals; sounds apart.
 * Species someone marked as wrongly named (`removed`) are listed on their own.
 */
export function summarize(record) {
  const all = Object.values(record.species).map(s => ({ ...s, bouts: s.bouts || bouts(s.times) }));
  const byHeard = (a, b) => b.bouts.length - a.bouts.length || b.times.length - a.times.length || b.best - a.best;
  const kept = all.filter(s => !s.removed);
  return {
    birds: kept.filter(s => s.group === 'Aves').sort(byHeard),
    animals: kept.filter(s => s.group !== 'Aves' && s.group !== 'Sound').sort(byHeard),
    sounds: kept.filter(s => s.group === 'Sound').sort(byHeard),
    removed: all.filter(s => s.removed).sort(byHeard),
  };
}

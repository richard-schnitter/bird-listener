/**
 * Bird Listener: the three screens (home, listening, results) and what joins them.
 */
import { engine } from './engine.js';
import { Recorder, decodeFile } from './recorder.js';
import { Session, sessionSeconds, summarize } from './session.js';
import { store } from './store.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Species photos: the BirdNET taxonomy's image service, the one the BirdNET apps use
const photoUrl = sci => `https://birdnet.cornell.edu/taxonomy/api/image/${encodeURIComponent(sci)}?size=medium`;
const BLANK = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="#5d6a62"><ellipse cx="250" cy="295" rx="125" ry="85" transform="rotate(-14 250 295)"/><circle cx="345" cy="215" r="54"/><path d="M388 196l58 20-56 18zM160 300l-104-34 26 78z"/></svg>');

const HINT = 'Keep this page open: the screen stays on by itself. Lay the phone face up with nothing over the microphone.';
const NO_WAKE = 'This browser cannot keep the screen on. Set your phone\'s screen timeout to its longest setting first: listening stops when the screen locks.';

let live = null;        // the session in progress: { session, mode, rec, endAt, timer, ... }
let primaryAction = null;
let wakeLock = null;
let player = null;      // { audio, button } of the clip that is playing

/* ---------------- small helpers ---------------- */

const time = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = ms => new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
const shortDay = ms => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

/** 754 -> "12:34" */
function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** 1800 -> "30 min", 45 -> "45 s" */
function span(seconds) {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  const m = Math.round(seconds / 60);
  return m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

function show(name) {
  for (const v of ['home', 'listen', 'results']) $(`view-${v}`).hidden = v !== name;
  document.body.classList.toggle('listening', name === 'listen');
  window.scrollTo(0, 0);
}

function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

function setPrimary(label, action) {
  $('primary').textContent = label;
  $('primary').disabled = !action;
  primaryAction = action;
}

/* ---------------- the bird model ---------------- */

async function initModel() {
  setPrimary('Checking…', null);
  try {
    const mb = await engine.downloadSize();
    if (await engine.downloaded()) return loadModel();
    setPrimary(`Download the bird model (${mb} MB)`, loadModel);
    setStatus('One download, then it stays on this phone. Best done on Wi-Fi.');
  } catch (err) {
    setPrimary('Try again', initModel);
    setStatus(err.message, true);
  }
}

async function loadModel() {
  setPrimary('Getting ready…', null);
  try {
    await engine.load(p => {
      if (p.starting) {
        $('progress').hidden = true;
        setStatus('Starting the bird model…');
      } else if (p.loaded < p.total) {
        $('progress').hidden = false;
        $('progress').firstElementChild.style.width = `${(100 * p.loaded / p.total).toFixed(1)}%`;
        setStatus(`Downloading the bird model: ${Math.round(p.loaded / 1048576)} of ${Math.round(p.total / 1048576)} MB`);
      }
    });
    $('progress').hidden = true;
    setPrimary('Start listening', startListening);
    setStatus('Ready. From here on it also works without internet.');
  } catch (err) {
    $('progress').hidden = true;
    setPrimary('Try again', loadModel);
    setStatus(`The bird model could not be loaded: ${err.message}`, true);
  }
}

/* ---------------- location ---------------- */

/** The place to filter by: { location, geo, note }. Asks for the location if it is wanted. */
async function findPlace() {
  if (!$('use-location').checked) return { location: null, geo: null, note: '' };
  let location = null;
  try {
    if (!navigator.geolocation) throw new Error('no geolocation');
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000, maximumAge: 86400000 }));
    // About a kilometre is all the model needs
    location = { lat: Math.round(pos.coords.latitude * 100) / 100, lon: Math.round(pos.coords.longitude * 100) / 100 };
    localStorage.setItem('bird-listener-place', JSON.stringify(location));
  } catch {
    try { location = JSON.parse(localStorage.getItem('bird-listener-place')); } catch { /* none kept */ }
  }
  if (location) {
    try {
      return { location, geo: await engine.locate(location.lat, location.lon), note: '' };
    } catch (err) {
      console.error('Geomodel:', err);
    }
  }
  return { location: null, geo: null, note: 'No location, so birds from anywhere in the world are considered.' };
}

/* ---------------- listening ---------------- */

function micMessage(err) {
  if (err?.name === 'NotAllowedError') return 'The microphone is blocked for this page. Allow it in the browser\'s site settings, then try again.';
  if (err?.name === 'NotFoundError') return 'No microphone was found.';
  return err?.message || 'The microphone could not be started.';
}

function openListen({ title, countdown, sub, mic }) {
  $('listen-title').textContent = title;
  $('countdown').textContent = countdown;
  $('listen-sub').textContent = sub;
  $('listen-note').textContent = live.note || '';
  $('level').parentElement.hidden = !mic;
  $('listen-hint').hidden = !mic;
  $('listen-hint').textContent = HINT;
  $('heard-count').textContent = 'No birds yet';
  $('heard-list').innerHTML = '';
  show('listen');
}

async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    $('listen-hint').textContent = HINT;
  } catch {
    wakeLock = null;
    $('listen-hint').textContent = NO_WAKE;
  }
}

async function startListening() {
  const minutes = +document.querySelector('input[name="minutes"]:checked').value;
  setPrimary('Starting…', null);
  setStatus('Waiting for the microphone…');
  const rec = new Recorder();
  try {
    await rec.open();
  } catch (err) {
    setPrimary('Start listening', startListening);
    setStatus(micMessage(err), true);
    return;
  }
  setStatus('Checking where you are…');
  const place = await findPlace();
  const session = new Session({ plannedSeconds: minutes * 60, source: 'mic', location: place.location, geo: place.geo });
  live = { session, mode: 'mic', rec, endAt: session.record.startedAt + minutes * 60000, level: 0, lastSave: Date.now(), note: place.note };
  session.onUpdate = renderHeard;
  session.onFailed = () => endLive('failed');
  rec.onLost = () => {
    session.record.interruptions++;
    $('listen-note').textContent = 'The microphone was taken by something else on the phone. What was heard so far is kept.';
  };
  try {
    await rec.start(pcm => session.push(pcm), level => { if (live && level > live.level) live.level = level; });
  } catch (err) {
    rec.stop();
    live = null;
    setPrimary('Start listening', startListening);
    setStatus(micMessage(err), true);
    return;
  }
  openListen({ title: 'Listening', countdown: clock(minutes * 60), sub: `until ${time(live.endAt)}`, mic: true });
  await keepAwake();
  await session.save();
  live.timer = setInterval(tick, 250);
  setPrimary('Start listening', startListening);
  setStatus('');
}

function tick() {
  if (!live || live.mode !== 'mic') return;
  const now = Date.now(), left = (live.endAt - now) / 1000;
  $('countdown').textContent = clock(left);
  // Microphone level on a decibel scale: -70 dB (silence) to -10 dB (loud)
  const db = 20 * Math.log10(live.level + 1e-7);
  $('level').style.width = `${Math.max(0, Math.min(100, (db + 70) / 60 * 100)).toFixed(0)}%`;
  live.level *= 0.5;
  if (now - live.lastSave > 15000) {
    live.lastSave = now;
    live.session.save();
  }
  if (left <= 0) endLive('done');
}

function renderHeard(record) {
  if (!live || live.session.record !== record) return;
  const birds = summarize(record).birds;
  $('heard-count').textContent = birds.length ? `${plural(birds.length, 'bird')} so far` : 'No birds yet';
  const latest = birds.sort((a, b) => b.times[b.times.length - 1] - a.times[a.times.length - 1]).slice(0, 4);
  $('heard-list').innerHTML = latest.map(b => `<li>${esc(b.name)}</li>`).join('');
}

async function endLive(status) {
  if (!live || live.ending) return;
  live.ending = true;
  clearInterval(live.timer);
  live.rec?.stop();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  await live.session.finish(status);
  const id = live.session.record.id;
  live = null;
  try { navigator.vibrate?.(300); } catch { /* not allowed */ }
  if (location.hash === `#s-${id}`) route(); else location.hash = `s-${id}`;
}

document.addEventListener('visibilitychange', async () => {
  if (!live || live.mode !== 'mic') return;
  if (document.hidden) {
    live.hiddenAt = Date.now();
    live.session.save();
  } else {
    if (live.hiddenAt) {
      const r = live.session.record;
      r.interruptions++;
      r.hiddenSeconds = (r.hiddenSeconds || 0) + (Date.now() - live.hiddenAt) / 1000;
      live.hiddenAt = null;
    }
    await live.rec.resume();
    await keepAwake();
  }
});

window.addEventListener('pagehide', () => { live?.session.save(); });

/* ---------------- a recording instead of the microphone ---------------- */

async function runFile(getBytes, name) {
  if (live) return;
  if (!engine.ready) {
    setStatus('The bird model is needed first: use the button above, then choose the recording again.', true);
    $('primary').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  setStatus('Reading the recording…');
  let pcm;
  try {
    pcm = await decodeFile(await getBytes());
  } catch (err) {
    console.error(err);
    setStatus('That file could not be read as audio.', true);
    return;
  }
  const place = await findPlace();
  const session = new Session({ source: 'file', fileName: name, location: place.location, geo: place.geo });
  live = { session, mode: 'file', note: place.note };
  session.onUpdate = renderHeard;
  openListen({ title: 'Analysing', countdown: '0%', sub: name, mic: false });
  setStatus('');
  let failed = false;
  try {
    await session.analyseFile(pcm, done => { $('countdown').textContent = `${Math.round(done * 100)}%`; });
  } catch (err) {
    console.error(err);
    failed = true;
  }
  if (live?.session === session) endLive(failed ? 'failed' : 'done');
}

/* ---------------- home ---------------- */

async function showHome() {
  show('home');
  let sessions = [];
  try {
    sessions = await store.listSessions();
  } catch (err) {
    console.error(err);
  }
  $('no-sessions').hidden = sessions.length > 0;
  $('sessions').innerHTML = sessions.map(r => {
    const birds = summarize(r).birds;
    const names = birds.slice(0, 3).map(b => esc(b.name)).join(', ') + (birds.length > 3 ? '…' : '');
    const what = r.source === 'file' ? `Recording · ${span(sessionSeconds(r))}` : span(sessionSeconds(r));
    return `<li><a href="#s-${esc(r.id)}">
      <strong>${esc(shortDay(r.startedAt))}, ${esc(time(r.startedAt))}</strong>
      <span>${what} · ${birds.length ? `${plural(birds.length, 'bird')}: ${names}` : 'no birds'}</span>
    </a></li>`;
  }).join('');
}

/* ---------------- results ---------------- */

function creditLine(credit) {
  if (!credit) return '';
  const [author, license, source] = credit;
  if (/macaulay/i.test(source || '')) return `© ${author || 'Macaulay Library'} / Macaulay Library`;
  const lic = (license || '').toUpperCase().replace(/-/g, ' ').replace(/^CC BY /, 'CC BY-').replace(/(NC|ND|SA) (NC|ND|SA)/, '$1-$2');
  return [author, lic].filter(Boolean).join(' · ');
}

function tagOf(bird) {
  if (bird.best >= 0.8 && bird.times.length >= 2) return ['sure', 'Clear'];
  if (bird.best >= 0.55) return ['likely', 'Likely'];
  return ['maybe', 'Faint'];
}

function birdCard(bird, record, total) {
  const at = t => (record.source === 'file' ? clock(t) : time(record.startedAt + t * 1000));
  const [tagClass, tagText] = tagOf(bird);
  const marks = bird.bouts.map(([a, b]) => {
    const left = Math.min(99, 100 * a / total), width = Math.max(0.8, 100 * (b - a + 3) / total);
    return `<i style="left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%"></i>`;
  }).join('');
  const credit = creditLine(bird.credit);
  const other = bird.en && bird.en !== bird.name ? ` · ${esc(bird.en)}` : '';
  return `<article class="bird">
    <figure>
      <img src="${esc(photoUrl(bird.sci))}" alt="${esc(bird.name)}" loading="lazy">
      ${credit ? `<figcaption>Photo: ${esc(credit)}</figcaption>` : ''}
    </figure>
    <div class="body">
      <h3>${esc(bird.name)}</h3>
      <p class="sci">${esc(bird.sci)}${other}</p>
      <p class="facts">
        <span class="tag ${tagClass}">${tagText}</span>
        <span>Heard <b>${plural(bird.bouts.length, 'time')}</b></span>
        <span>First at <b>${esc(at(bird.times[0]))}</b></span>
        <span>Best match <b>${Math.round(bird.best * 100)}%</b></span>
      </p>
      <div class="timeline" title="When it was heard during the session">${marks}</div>
      <div class="timeline-ends"><span>${esc(at(0))}</span><span>${esc(at(total))}</span></div>
      ${bird.clipAt != null ? `<button class="button small play" data-index="${bird.index}">▶ Play what was heard</button>` : ''}
    </div>
  </article>`;
}

let shown = null;   // the record on the results screen

async function showResults(id) {
  let record = null;
  try {
    record = await store.getSession(id);
  } catch (err) {
    console.error(err);
  }
  if (!record) { location.hash = ''; return; }
  shown = record;
  stopClip();
  const { birds, animals, sounds } = summarize(record), total = Math.max(3, sessionSeconds(record));

  $('result-eyebrow').textContent = day(record.startedAt);
  $('result-title').textContent = birds.length ? `${plural(birds.length, 'bird')} heard` : 'No birds heard';
  $('result-lead').textContent = record.source === 'file'
    ? `${record.fileName || 'Recording'} · ${span(total)}`
    : `Listened for ${span(total)}, from ${time(record.startedAt)}`;

  const notes = [];
  if (record.status === 'stopped' && record.source === 'mic') notes.push(`Stopped early (planned: ${span(record.plannedSeconds)}).`);
  if (record.status === 'running' || record.status === 'interrupted') notes.push('This session was cut short: the page was closed or the phone stopped it.');
  if (record.status === 'failed') notes.push('The bird model stopped working part-way, most likely because the phone ran out of memory.');
  if (record.hiddenSeconds > 5) notes.push(`The page was in the background for about ${span(record.hiddenSeconds)}; listening may have paused then.`);
  if (!record.location) notes.push('No location was used, so birds from anywhere in the world were considered.');
  $('result-notes').hidden = !notes.length;
  $('result-notes').textContent = notes.join(' ');

  $('birds').innerHTML = birds.length
    ? birds.map(b => birdCard(b, record, total)).join('')
    : `<div class="empty"><strong>Quiet out there</strong>Nothing was clear enough to name. Early morning is the busiest time; try again around sunrise, away from traffic and wind.</div>`;
  for (const img of $('birds').querySelectorAll('img')) {
    img.addEventListener('error', () => {
      img.src = BLANK;
      img.classList.add('blank');
      img.nextElementSibling?.remove();
    }, { once: true });
  }

  const others = [...animals, ...sounds];
  $('others').hidden = !others.length;
  $('other-list').innerHTML = others.map(o => `<span>${esc(o.name)}</span>`).join('');

  $('delete').textContent = 'Delete this session';
  delete $('delete').dataset.armed;
  show('results');
}

function stopClip() {
  if (!player) return;
  player.audio.pause();
  URL.revokeObjectURL(player.audio.src);
  player.button.textContent = '▶ Play what was heard';
  player = null;
}

$('birds').addEventListener('click', async e => {
  const button = e.target.closest('.play');
  if (!button || !shown) return;
  const same = player?.button === button;
  stopClip();
  if (same) return;
  const wav = await store.getClip(shown.id, +button.dataset.index).catch(() => null);
  if (!wav) { button.textContent = 'No clip was kept'; button.disabled = true; return; }
  const audio = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })));
  player = { audio, button };
  button.textContent = '■ Stop';
  audio.addEventListener('ended', () => { if (player?.audio === audio) stopClip(); });
  audio.play().catch(() => stopClip());
});

$('delete').addEventListener('click', async () => {
  const button = $('delete');
  if (!button.dataset.armed) {
    button.dataset.armed = '1';
    button.textContent = 'Tap again to delete for good';
    setTimeout(() => { delete button.dataset.armed; button.textContent = 'Delete this session'; }, 4000);
    return;
  }
  if (shown) await store.deleteSession(shown.id).catch(err => console.error(err));
  shown = null;
  location.hash = '';
});

/* ---------------- wiring ---------------- */

async function route() {
  if (live) { show('listen'); return; }
  const m = location.hash.match(/^#s-(.+)$/);
  if (m) await showResults(m[1]); else await showHome();
}

$('primary').addEventListener('click', () => primaryAction?.());
$('stop').addEventListener('click', () => endLive('stopped'));
$('file').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) runFile(() => file.arrayBuffer(), file.name);
});
$('sample').addEventListener('click', () => runFile(() => engine.sample(), 'BirdNET sample soundscape'));
$('use-location').checked = localStorage.getItem('bird-listener-use-location') !== 'no';
$('use-location').addEventListener('change', e => localStorage.setItem('bird-listener-use-location', e.target.checked ? 'yes' : 'no'));
window.addEventListener('hashchange', route);

(async () => {
  // A session the phone cut off (page closed, battery) is kept as far as it got
  try {
    for (const r of await store.listSessions()) {
      if (r.status !== 'running') continue;
      r.status = 'interrupted';
      r.endedAt = r.startedAt + (r.audioSeconds || 0) * 1000;
      await store.saveSession(r);
    }
  } catch (err) {
    console.error(err);
  }
  await route();
  initModel();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(err => console.warn('Offline mode is off:', err));
})();

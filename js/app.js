/**
 * Bird Listener: the screens (home, listening, results, map, joining a group) and
 * what joins them.
 */
import { engine } from './engine.js';
import { Recorder, decodeFile } from './recorder.js';
import { Session, sessionSeconds, summarize } from './session.js';
import { store } from './store.js';
import { cloud } from './cloud.js';
import { places, drawMap } from './map.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Species photos: the BirdNET taxonomy's image service, the one the BirdNET apps use
const photoUrl = sci => `https://birdnet.cornell.edu/taxonomy/api/image/${encodeURIComponent(sci)}?size=medium`;
const BLANK = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="#5d6a62"><ellipse cx="250" cy="295" rx="125" ry="85" transform="rotate(-14 250 295)"/><circle cx="345" cy="215" r="54"/><path d="M388 196l58 20-56 18zM160 300l-104-34 26 78z"/></svg>');

// Illustrations: illustrations/index.json lists the species that have one, as
//   "<scientific name>": { "src": "<file in illustrations/, or an https address>", "credit": "<who made it, licence>" }
// A species that is not listed gets its photo.
let plates = null;
async function loadPlates() {
  if (plates) return plates;
  try {
    const res = await fetch('illustrations/index.json');
    plates = res.ok ? await res.json() : {};
  } catch {
    return {};          // no connection: photos this time, and try again next time
  }
  return plates;
}

// Reference calls: recordings that people shared on iNaturalist under a Creative
// Commons licence, looked up by species when the button is tapped.
const INAT = 'https://api.inaturalist.org/v1';
const references = new Map();   // scientific name -> Promise<[{ url, credit, page }]>

function referenceCalls(sci) {
  if (references.has(sci)) return references.get(sci);
  const job = (async () => {
    const json = async url => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`iNaturalist answered ${res.status}`);
      return res.json();
    };
    // iNaturalist may know the species under a newer name: only an exact match of
    // the name, or of the name it was found by, counts
    const taxa = await json(`${INAT}/taxa?${new URLSearchParams({ q: sci, rank: 'species', is_active: 'true', per_page: '5' })}`);
    const taxon = (taxa.results || []).find(t => t.name === sci || t.matched_term === sci);
    if (!taxon) return [];
    const found = await json(`${INAT}/observations?${new URLSearchParams({
      taxon_id: taxon.id, sounds: 'true', quality_grade: 'research',
      sound_license: 'cc0,cc-by,cc-by-nc,cc-by-sa,cc-by-nc-sa', order_by: 'votes', per_page: '6',
    })}`);
    const out = [];
    for (const o of found.results || []) {
      const sound = (o.sounds || []).find(s => s.file_url && s.license_code);
      if (!sound) continue;
      const credit = (sound.attribution || '')
        .replace(/^\(c\)\s*/i, '© ')
        .replace(/,?\s*(some|no) rights reserved\s*\(([^)]+)\)\s*$/i, ', $2');
      out.push({ url: sound.file_url, credit: credit || sound.license_code.toUpperCase(), page: `https://www.inaturalist.org/observations/${o.id}` });
    }
    return out;
  })();
  job.catch(() => references.delete(sci));
  references.set(sci, job);
  return job;
}

const HINT = 'Keep this page open: the screen stays on by itself. Lay the phone face up with nothing over the microphone.';
const NO_WAKE = 'This browser cannot keep the screen on. Set your phone\'s screen timeout to its longest setting first: listening stops when the screen locks.';

let live = null;        // the session in progress: { session, mode, rec, endAt, timer, ... }
let primaryAction = null;
let wakeLock = null;
let player = null;      // { audio, button, label } of the clip that is playing
let view = 'home';

/* ---------------- small helpers ---------------- */

const time = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = ms => new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
const shortDay = ms => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const listed = (names, max) => names.slice(0, max).join(', ') + (names.length > max ? `, +${names.length - max}` : '');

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
  view = name;
  for (const v of ['home', 'listen', 'results', 'map', 'join']) $(`view-${v}`).hidden = v !== name;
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

/**
 * Where the phone is: { location, spot, geo, note }. `spot` is the exact place, for
 * the map; `location` is rounded to about a kilometre, which is all the species
 * filter (`geo`) needs. Asks for the location if it is wanted.
 */
async function findPlace() {
  if (!$('use-location').checked) return { location: null, spot: null, geo: null, note: '' };
  let location = null, spot = null;
  try {
    if (!navigator.geolocation) throw new Error('no geolocation');
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }));
    const { latitude, longitude, accuracy } = pos.coords;
    spot = { lat: +latitude.toFixed(6), lon: +longitude.toFixed(6), acc: Math.round(accuracy) };
    location = { lat: Math.round(latitude * 100) / 100, lon: Math.round(longitude * 100) / 100 };
    localStorage.setItem('bird-listener-place', JSON.stringify(location));
  } catch {
    // No fix this time: the last known area still serves the species filter
    try { location = JSON.parse(localStorage.getItem('bird-listener-place')); } catch { /* none kept */ }
  }
  if (location) {
    try {
      const geo = await engine.locate(location.lat, location.lon);
      return { location, spot, geo, note: spot ? '' : 'The phone gave no position this time, so this session will not be on the map.' };
    } catch (err) {
      console.error('Geomodel:', err);
    }
  }
  return { location: null, spot, geo: null, note: 'No location, so birds from anywhere in the world are considered.' };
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
  const session = new Session({ plannedSeconds: minutes * 60, source: 'mic', location: place.location, spot: place.spot, geo: place.geo });
  const group = cloud.group();
  if (group && $('share-new').checked) session.record.shared = { group: group.code, state: 'pending' };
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
  const id = live.session.record.id, share = live.session.record.shared?.state === 'pending';
  live = null;
  if (share) shareRecord(id);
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

/* ---------------- the group ---------------- */

const sharing = new Map();   // session id -> the upload in progress
let feedAt = 0;              // when the group's sessions were last fetched
let feedError = '';

const inGroup = record => record.remote || (record.shared?.state === 'done' && record.shared.group === cloud.group()?.code);

/** Names in this phone's language for a session that came from the group. */
function localize(record) {
  const sp = engine.species;
  if (sp && record.remote) {
    for (const s of Object.values(record.species)) if (sp.sci[s.index] === s.sci) s.name = sp.names[s.index];
  }
  return record;
}

/** Change only the sharing state of a stored session. */
async function setShared(id, shared) {
  const record = await store.getSession(id);
  if (!record) return;
  record.shared = shared;
  await store.saveSession(record);
  if (shown?.record.id === id && !shown.record.remote) {
    shown.record.shared = shared;
    renderShare();
  }
}

/** Put a finished session of this phone in the group (once at a time per session). */
function shareRecord(id) {
  if (sharing.has(id)) return sharing.get(id);
  const job = (async () => {
    const group = cloud.group(), record = await store.getSession(id).catch(() => null);
    if (!group || !record || record.status === 'running') return;
    if (!Object.values(record.species).some(s => s.group !== 'Sound')) {
      await setShared(id, { group: group.code, state: 'empty' });
      return;
    }
    await setShared(id, { group: group.code, state: 'sending' });
    try {
      await cloud.share(record, sessionSeconds(record), (done, total) => {
        if (shown?.record.id === id) $('share-state').textContent = `Sharing with ${group.name}: ${done} of ${plural(total, 'clip')} sent…`;
      });
      await setShared(id, { group: group.code, state: 'done', at: Date.now() });
      feedAt = 0;
    } catch (err) {
      console.warn('Sharing:', err);
      await setShared(id, { group: group.code, state: 'pending' });
    }
  })().finally(() => sharing.delete(id));
  sharing.set(id, job);
  return job;
}

/** Sessions that could not be shared when they ended (no connection) are sent now. */
async function sharePending() {
  const group = cloud.group();
  if (!group) return;
  for (const r of await store.listSessions().catch(() => [])) {
    if (r.status !== 'running' && r.shared?.group === group.code && (r.shared.state === 'pending' || r.shared.state === 'sending')) await shareRecord(r.id);
  }
}

/** Copy the "removed as wrong" marks of `remote` onto `record`; true if anything changed. */
function applyMarks(record, remote) {
  let changed = false;
  for (const s of Object.values(record.species)) {
    const mark = remote.species[s.index]?.removed || null;
    if ((s.removed?.at || 0) !== (mark?.at || 0)) {
      if (mark) s.removed = mark; else delete s.removed;
      changed = true;
    }
  }
  return changed;
}

/** What others marked as wrong in my shared sessions is noted on this phone too. */
async function syncMarks() {
  const code = cloud.group()?.code;
  for (const remote of cloud.sessions || []) {
    const own = await store.getSession(remote.id).catch(() => null);
    if (!own || own.shared?.state !== 'done' || own.shared.group !== code) continue;
    if (applyMarks(own, remote)) await store.saveSession(own);
  }
}

/** Fetch the group's sessions, unless that was done a moment ago. */
async function refreshFeed(force = false) {
  if (!cloud.group()) { feedError = ''; return; }
  if (!force && cloud.sessions && Date.now() - feedAt < 20000) return;
  try {
    await cloud.refresh();
    feedAt = Date.now();
    feedError = '';
    await syncMarks();
  } catch (err) {
    feedError = err.message;
  }
}

function renderGroup() {
  $('group-panel').hidden = !cloud.available;
  const group = cloud.group(), me = cloud.me();
  $('group-none').hidden = !!group;
  $('group-in').hidden = !group;
  $('share-row').hidden = !group;
  $('group-heading').textContent = group ? 'Your group' : 'Birding with friends';
  if (group) {
    $('group-title').textContent = group.name;
    $('group-me').textContent = `You are ${me.name} here.`;
    $('share-group').textContent = group.name;
  } else if (!$('my-name').value) {
    $('my-name').value = me.name;
  }
}

function groupStatus(text, error = false) {
  $('group-status').textContent = text;
  $('group-status').classList.toggle('error', error);
}

$('group-create').addEventListener('click', async () => {
  const me = $('my-name').value.trim(), name = $('group-name').value.trim();
  if (!me || !name) { groupStatus('Fill in your name and a name for the group first.', true); return; }
  $('group-create').disabled = true;
  groupStatus('Starting the group…');
  try {
    cloud.setName(me);
    await cloud.createGroup(name);
    groupStatus('The group is ready. Invite a friend to see each other\'s birds.');
    renderGroup();
    renderSessions();
  } catch (err) {
    groupStatus(err.message, true);
  }
  $('group-create').disabled = false;
});

$('group-invite').addEventListener('click', async () => {
  const group = cloud.group(), url = cloud.inviteLink();
  $('group-link').value = url;
  $('group-link').hidden = false;
  const warning = 'Anyone who has this link can see the group\'s sessions and change them, so send it only to people you trust.';
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Bird Listener', text: `Join "${group.name}" on Bird Listener, so we see each other's birds:`, url });
      groupStatus(warning);
      return;
    } catch (err) {
      if (err?.name === 'AbortError') { groupStatus(warning); return; }
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    groupStatus(`The invite link is copied. ${warning}`);
  } catch {
    groupStatus(`Copy the link above and send it to your friend. ${warning}`);
  }
});

$('group-link').addEventListener('focus', e => e.target.select());

$('group-rename').addEventListener('click', () => {
  const name = prompt('Your name in the group', cloud.me().name)?.trim();
  if (!name) return;
  cloud.setName(name);
  renderGroup();
  groupStatus('Done. Sessions you shared before keep the old name.');
});

$('group-leave').addEventListener('click', () => {
  const button = $('group-leave');
  if (!button.dataset.armed) {
    button.dataset.armed = '1';
    button.textContent = 'Tap again to leave';
    setTimeout(() => { delete button.dataset.armed; button.textContent = 'Leave the group'; }, 4000);
    return;
  }
  delete button.dataset.armed;
  button.textContent = 'Leave the group';
  cloud.leaveGroup();
  feedAt = 0;
  feedError = '';
  $('group-link').hidden = true;
  groupStatus('You left the group. What you shared stays there; your own sessions stay on this phone.');
  renderGroup();
  renderSessions();
});

$('share-new').checked = localStorage.getItem('bird-listener-share') !== 'no';
$('share-new').addEventListener('change', e => localStorage.setItem('bird-listener-share', e.target.checked ? 'yes' : 'no'));

/* ---------------- joining with an invite link ---------------- */

let invitation = null;   // { code, name }

async function showJoin(code) {
  invitation = null;
  $('join-form').hidden = true;
  $('join-title').textContent = 'Join a group';
  $('join-lead').textContent = 'Looking up the invitation…';
  $('join-status').textContent = '';
  show('join');
  if (!cloud.available) { $('join-lead').textContent = 'Groups are not set up in this copy of the app.'; return; }
  const current = cloud.group();
  if (current?.code === code) { location.hash = ''; return; }
  let name;
  try {
    name = await cloud.peekGroup(code);
  } catch (err) {
    $('join-lead').textContent = err.message;
    return;
  }
  if (!name) { $('join-lead').textContent = 'This invite link does not lead to a group. Ask your friend for a new one.'; return; }
  invitation = { code, name };
  $('join-title').textContent = `Join ${name}`;
  $('join-lead').textContent = current
    ? `This phone is in ${current.name} now. Joining moves it to ${name}; what you shared with ${current.name} stays there.`
    : 'You will see each other\'s sessions and birds on one map, and anyone in the group can remove a bird the app got wrong.';
  $('join-name').value = cloud.me().name;
  $('join-form').hidden = false;
}

$('join-go').addEventListener('click', () => {
  const name = $('join-name').value.trim();
  if (!invitation) return;
  if (!name) {
    $('join-status').textContent = 'Type your name first, so the others know whose birds they see.';
    $('join-status').classList.add('error');
    return;
  }
  cloud.setName(name);
  cloud.joinGroup(invitation.code, invitation.name);
  feedAt = 0;
  location.hash = '';
});

/* ---------------- home ---------------- */

/** This phone's sessions and, in a group, everyone else's: newest first. */
async function allSessions() {
  let local = [];
  try {
    local = await store.listSessions();
  } catch (err) {
    console.error(err);
  }
  const mine = new Set(local.map(r => r.id));
  const others = (cloud.group() && cloud.sessions || []).filter(r => !mine.has(r.id)).map(localize);
  return [...local, ...others].sort((a, b) => b.startedAt - a.startedAt);
}

const whose = record => (!record.remote || record.owner.id === cloud.me().id ? 'You' : record.owner.name);
const link = record => `#${record.remote ? 'g' : 's'}-${record.id}`;

async function renderSessions() {
  const sessions = await allSessions(), group = cloud.group();
  $('no-sessions').hidden = sessions.length > 0;
  $('feed-note').hidden = !feedError;
  $('feed-note').textContent = feedError ? `${feedError} Only this phone's sessions are shown.` : '';
  $('sessions').innerHTML = sessions.map(r => {
    const birds = summarize(r).birds;
    const names = birds.slice(0, 3).map(b => esc(b.name)).join(', ') + (birds.length > 3 ? '…' : '');
    const what = r.source === 'file' ? `Recording · ${span(sessionSeconds(r))}` : span(sessionSeconds(r));
    const who = group && (r.remote || inGroup(r)) ? `<em class="who">${esc(whose(r))}</em>` : '';
    return `<li><a href="${esc(link(r))}">
      <strong>${esc(shortDay(r.startedAt))}, ${esc(time(r.startedAt))}</strong>${who}
      <span>${what} · ${birds.length ? `${plural(birds.length, 'bird')}: ${names}` : 'no birds'}</span>
    </a></li>`;
  }).join('');
}

async function showHome() {
  show('home');
  renderGroup();
  await renderSessions();
  if (!cloud.group()) return;
  await refreshFeed();
  if (view === 'home') await renderSessions();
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

const PLAY = '▶ Play what was heard';
const REFERENCE = '♪ Reference call';

function birdCard(bird, record, total) {
  const at = t => (record.source === 'file' ? clock(t) : time(record.startedAt + t * 1000));
  const [tagClass, tagText] = tagOf(bird);
  const marks = bird.bouts.map(([a, b]) => {
    const left = Math.min(99, 100 * a / total), width = Math.max(0.8, 100 * (b - a + 3) / total);
    return `<i style="left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%"></i>`;
  }).join('');
  const credit = creditLine(bird.credit), photo = credit ? `Photo: ${credit}` : '';
  const other = bird.en && bird.en !== bird.name ? ` · ${esc(bird.en)}` : '';
  const plate = plates?.[bird.sci];
  const picture = plate
    ? `<figure class="plate">
      <img src="${esc(/^https:/.test(plate.src) ? plate.src : `illustrations/${plate.src}`)}" alt="${esc(bird.name)}" loading="lazy"
        data-photo="${esc(photoUrl(bird.sci))}" data-photo-credit="${esc(photo)}">
      ${plate.credit ? `<figcaption>Illustration: ${esc(plate.credit)}</figcaption>` : ''}
    </figure>`
    : `<figure>
      <img src="${esc(photoUrl(bird.sci))}" alt="${esc(bird.name)}" loading="lazy">
      ${photo ? `<figcaption>${esc(photo)}</figcaption>` : ''}
    </figure>`;
  return `<article class="bird">
    ${picture}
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
      <div class="buttons">
        ${bird.clipAt != null ? `<button class="button small play" data-index="${bird.index}">${PLAY}</button>` : ''}
        <button class="button small reference" data-sci="${esc(bird.sci)}">${REFERENCE}</button>
        <button class="button small strike" data-index="${bird.index}">Not this bird</button>
      </div>
      <p class="reference-note muted" hidden></p>
    </div>
  </article>`;
}

function removedRow(s) {
  const by = !s.removed.name ? '' : s.removed.by === cloud.me().id ? 'by you ' : `by ${s.removed.name} `;
  return `<li>
    <div class="what"><strong>${esc(s.name)}</strong><span>Removed ${esc(by)}on ${esc(shortDay(s.removed.at))} · best match ${Math.round(s.best * 100)}%</span></div>
    ${s.clipAt != null ? `<button class="button small play" data-index="${s.index}">${PLAY}</button>` : ''}
    <button class="button small restore" data-index="${s.index}">Put back</button>
  </li>`;
}

let shown = null;   // the results screen: { record }

function resultError(text) {
  $('result-error').hidden = !text;
  $('result-error').textContent = text || '';
}

function renderShare() {
  const record = shown?.record, box = $('share-box'), button = $('share-toggle');
  const group = cloud.group(), shared = record?.shared;
  if (!record || record.remote || record.source !== 'mic' || record.status === 'running' || (!group && !shared)) { box.hidden = true; return; }
  box.hidden = false;
  button.hidden = false;
  button.disabled = false;
  const there = shared && group && shared.group === group.code ? group.name : 'a group you have left';
  if (shared?.state === 'done') {
    $('share-state').textContent = `Shared with ${there}.`;
    button.textContent = 'Stop sharing';
    button.dataset.act = 'stop';
  } else if (shared?.state === 'sending' && sharing.has(record.id)) {
    $('share-state').textContent = `Sharing with ${there}…`;
    button.hidden = true;
  } else if (shared && group && shared.group === group.code && (shared.state === 'pending' || shared.state === 'sending')) {
    $('share-state').textContent = `Not shared yet: ${there} could not be reached. The app tries again when it is next opened.`;
    button.textContent = 'Try now';
    button.dataset.act = 'share';
  } else if (shared?.state === 'empty') {
    $('share-state').textContent = 'Not shared: nothing but background sound was heard.';
    button.hidden = true;
  } else if (group) {
    $('share-state').textContent = 'This session is only on this phone.';
    button.textContent = `Share with ${group.name}`;
    button.dataset.act = 'share';
  } else {
    box.hidden = true;
  }
}

$('share-toggle').addEventListener('click', async () => {
  const record = shown?.record, button = $('share-toggle');
  if (!record || record.remote) return;
  resultError('');
  if (button.dataset.act === 'share') {
    if (!cloud.group()) return;
    const job = shareRecord(record.id);
    renderShare();
    await job;
    return;
  }
  button.disabled = true;
  try {
    await cloud.unshare(record, record.shared.group);
    feedAt = 0;
    await setShared(record.id, null);
  } catch (err) {
    resultError(err.message);
    button.disabled = false;
  }
});

function renderResults() {
  const record = shown.record;
  const { birds, animals, sounds, removed } = summarize(record), total = Math.max(3, sessionSeconds(record));

  $('result-eyebrow').textContent = day(record.startedAt);
  $('result-title').textContent = birds.length ? `${plural(birds.length, 'bird')} heard` : 'No birds heard';
  const listened = `Listened for ${span(total)}, from ${time(record.startedAt)}`;
  $('result-lead').textContent = record.source === 'file'
    ? `${record.fileName || 'Recording'} · ${span(total)}`
    : record.remote ? `Heard by ${whose(record) === 'You' ? 'you' : record.owner.name} · ${listened}` : listened;

  const notes = [];
  if (record.status === 'stopped' && record.source === 'mic' && record.plannedSeconds) notes.push(`Stopped early (planned: ${span(record.plannedSeconds)}).`);
  if (record.status === 'running' || record.status === 'interrupted') notes.push('This session was cut short: the page was closed or the phone stopped it.');
  if (record.status === 'failed') notes.push('The bird model stopped working part-way, most likely because the phone ran out of memory.');
  if (record.hiddenSeconds > 5) notes.push(`The page was in the background for about ${span(record.hiddenSeconds)}; listening may have paused then.`);
  if (!record.location) notes.push('No location was used, so birds from anywhere in the world were considered.');
  $('result-notes').hidden = !notes.length;
  $('result-notes').textContent = notes.join(' ');

  const quiet = removed.some(s => s.group === 'Aves')
    ? 'Every bird the app named here was removed as wrong.'
    : 'Nothing was clear enough to name. Early morning is the busiest time; try again around sunrise, away from traffic and wind.';
  $('birds').innerHTML = birds.length
    ? birds.map(b => birdCard(b, record, total)).join('')
    : `<div class="empty"><strong>Quiet out there</strong>${quiet}</div>`;
  for (const img of $('birds').querySelectorAll('img')) {
    img.addEventListener('error', function failed() {
      const caption = img.nextElementSibling;
      if (img.dataset.photo) {
        // The illustration did not load: the photo instead
        img.parentElement.classList.remove('plate');
        if (img.dataset.photoCredit && caption) caption.textContent = img.dataset.photoCredit; else caption?.remove();
        img.src = img.dataset.photo;
        delete img.dataset.photo;
        return;
      }
      img.removeEventListener('error', failed);
      img.src = BLANK;
      img.classList.add('blank');
      caption?.remove();
    });
  }

  const others = [...animals, ...sounds];
  $('others').hidden = !others.length;
  $('other-list').innerHTML = others.map(o => `<span>${esc(o.name)}</span>`).join('');

  $('removed').hidden = !removed.length;
  $('removed-list').innerHTML = removed.map(removedRow).join('');

  renderShare();
  $('delete').parentElement.hidden = !!record.remote;
  $('delete').textContent = 'Delete this session';
  delete $('delete').dataset.armed;
}

async function showResults(kind, id) {
  stopClip();
  resultError('');
  let record = await store.getSession(id).catch(err => { console.error(err); return null; });
  if (!record && kind === 'g' && cloud.group()) {
    record = cloud.sessions?.find(r => r.id === id) || await cloud.session(id).catch(() => null);
    if (record) localize(record);
  }
  if (!record) { location.hash = ''; return; }
  await loadPlates();
  shown = { record };
  renderResults();
  show('results');

  // Someone else may have removed a bird or put one back since this was fetched
  if (!inGroup(record)) return;
  const fresh = await cloud.session(id).catch(() => undefined);
  if (shown?.record !== record || fresh === undefined) return;
  if (!fresh) {
    if (record.remote) location.hash = '';
    return;
  }
  if (applyMarks(record, fresh)) {
    if (!record.remote) await store.saveSession(record);
    stopClip();
    renderResults();
  }
}

function stopClip() {
  if (!player) return;
  player.audio.pause();
  if (player.audio.src.startsWith('blob:')) URL.revokeObjectURL(player.audio.src);
  player.button.textContent = player.label;
  player = null;
}

/** Play a recording of the species from iNaturalist; each tap after a stop plays the next one. */
async function playReference(button) {
  const record = shown.record, same = player?.button === button;
  stopClip();
  if (same) return;
  const note = button.closest('.bird').querySelector('.reference-note');
  const say = html => { note.hidden = false; note.innerHTML = html; };
  button.textContent = 'Looking…';
  let list;
  try {
    list = await referenceCalls(button.dataset.sci);
  } catch (err) {
    console.warn('Reference call:', err);
    if (button.isConnected) {
      button.textContent = REFERENCE;
      say('The reference call could not be fetched. Check the internet connection and try again.');
    }
    return;
  }
  if (shown?.record !== record || !button.isConnected) return;
  if (!list.length) {
    button.textContent = 'No reference call found';
    button.disabled = true;
    return;
  }
  stopClip();
  const n = (+button.dataset.next || 0) % list.length, ref = list[n];
  button.dataset.next = n + 1;
  const audio = new Audio(ref.url);
  player = { audio, button, label: REFERENCE };
  button.textContent = '■ Stop';
  say(`Reference ${n + 1} of ${list.length}: ${esc(ref.credit)}, on <a href="${esc(ref.page)}" target="_blank" rel="noopener">iNaturalist</a>.`
    + (list.length > 1 ? ' Tap again for another recording.' : ''));
  audio.addEventListener('ended', () => { if (player?.audio === audio) stopClip(); });
  audio.play().catch(() => {
    if (player?.audio !== audio) return;
    stopClip();
    say('That recording could not be played on this phone. Tap again for another one.');
  });
}

async function playClip(button) {
  const record = shown.record, same = player?.button === button;
  stopClip();
  if (same) return;
  const index = +button.dataset.index;
  let wav = null;
  if (record.remote) {
    button.textContent = 'Fetching…';
    try {
      wav = await cloud.clip(record.id, index);
    } catch (err) {
      button.textContent = PLAY;
      resultError(err.message);
      return;
    }
    if (shown?.record !== record || !button.isConnected) return;
  } else {
    wav = await store.getClip(record.id, index).catch(() => null);
  }
  if (!wav) { button.textContent = 'No clip was kept'; button.disabled = true; return; }
  const audio = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })));
  player = { audio, button, label: PLAY };
  button.textContent = '■ Stop';
  audio.addEventListener('ended', () => { if (player?.audio === audio) stopClip(); });
  audio.play().catch(() => stopClip());
}

/** Mark a species of the session on screen as wrongly named, or put it back. */
async function strike(index, on, button) {
  const record = shown.record, me = cloud.me();
  const removed = on ? { by: me.id, name: me.name, at: Date.now() } : null;
  resultError('');
  button.disabled = true;
  await sharing.get(record.id);            // an upload in progress goes first
  if (shown?.record !== record) return;
  if (inGroup(record)) {
    try {
      await cloud.setRemoved(record.id, index, removed);
    } catch (err) {
      button.disabled = false;
      resultError(err.kind === 'offline' ? err.message : 'That could not be changed: the session may no longer be in the group.');
      return;
    }
  }
  if (!record.remote) {
    const own = await store.getSession(record.id).catch(() => null);
    if (own?.species[index]) {
      if (removed) own.species[index].removed = removed; else delete own.species[index].removed;
      await store.saveSession(own);
    }
  }
  if (shown?.record !== record) return;
  if (removed) record.species[index].removed = removed; else delete record.species[index].removed;
  stopClip();
  renderResults();
}

$('view-results').addEventListener('click', e => {
  if (!shown) return;
  const button = e.target.closest('button[data-index], button.reference');
  if (!button) return;
  if (button.classList.contains('reference')) playReference(button);
  else if (button.classList.contains('play')) playClip(button);
  else if (button.classList.contains('strike')) strike(+button.dataset.index, true, button);
  else if (button.classList.contains('restore')) strike(+button.dataset.index, false, button);
});

$('delete').addEventListener('click', async () => {
  const button = $('delete'), record = shown?.record;
  if (!record || record.remote) return;
  if (!button.dataset.armed) {
    button.dataset.armed = '1';
    button.textContent = record.shared?.state === 'done' ? 'Tap again to delete it here and in the group' : 'Tap again to delete for good';
    setTimeout(() => { delete button.dataset.armed; button.textContent = 'Delete this session'; }, 4000);
    return;
  }
  resultError('');
  await sharing.get(record.id);
  const own = await store.getSession(record.id).catch(() => null);
  if (own?.shared && own.shared.state !== 'empty') {
    try {
      await cloud.unshare(own, own.shared.group);
      feedAt = 0;
    } catch (err) {
      resultError(`Not deleted: it could not be taken out of the group first. ${err.message}`);
      return;
    }
  }
  await store.deleteSession(record.id).catch(err => console.error(err));
  shown = null;
  location.hash = '';
});

/* ---------------- the map ---------------- */

let mapItems = [];   // { record, at, birds } of every session that has a place

function drawPlaces() {
  const sci = $('map-bird').value;
  const items = sci ? mapItems.filter(i => i.birds.some(b => b.sci === sci)) : mapItems;
  const list = places(items);
  const species = new Set(items.flatMap(i => i.birds.map(b => b.sci)));
  const chosen = sci && $('map-bird').selectedOptions[0]?.textContent;
  $('map-lead').textContent = !items.length ? ''
    : chosen ? `${chosen}: heard in ${plural(items.length, 'session')} at ${plural(list.length, 'place')}`
      : `${plural(species.size, 'bird')} in ${plural(items.length, 'session')} at ${plural(list.length, 'place')}`;
  const notes = [];
  if (!mapItems.length) notes.push('No session with birds has a place yet. A session gets one when "Use my location" is ticked and the phone knows where it is.');
  if (mapItems.some(i => !i.record.spot)) notes.push('Sessions from before the map was added are shown to the nearest kilometre.');
  if (feedError) notes.push(`${feedError} Only this phone's sessions are shown.`);
  $('map-note').textContent = notes.join(' ');
  return drawMap($('map'), list, place => place.items
    .slice(0, 8)
    .map(({ record, birds }) => {
      const who = cloud.group() && (record.remote || inGroup(record)) ? ` · ${esc(whose(record))}` : '';
      return `<p><a href="${esc(link(record))}">${esc(shortDay(record.startedAt))}, ${esc(time(record.startedAt))}</a>${who}
        <small>${esc(listed(birds.map(b => b.name), 6))}</small></p>`;
    }).join('') + (place.items.length > 8 ? `<p><small>and ${place.items.length - 8} more sessions here</small></p>` : ''));
}

async function showMap() {
  show('map');
  const group = cloud.group();
  $('map-eyebrow').textContent = group ? group.name : 'Map';
  await refreshFeed();
  mapItems = (await allSessions())
    .filter(r => r.source === 'mic')
    .map(record => ({ record, at: record.spot || record.location, birds: summarize(record).birds }))
    .filter(i => i.at && i.birds.length);
  const names = new Map();
  for (const i of mapItems) for (const b of i.birds) names.set(b.sci, b.name);
  const before = $('map-bird').value;
  $('map-bird').innerHTML = '<option value="">every bird</option>' + [...names]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([sci, name]) => `<option value="${esc(sci)}">${esc(name)}</option>`).join('');
  if (names.has(before)) $('map-bird').value = before;
  if (view !== 'map') return;
  try {
    await drawPlaces();
  } catch (err) {
    $('map-note').textContent = `${err.message} Check the internet connection and open the map again.`;
  }
}

$('map-bird').addEventListener('change', () => drawPlaces().catch(err => console.error(err)));

/* ---------------- wiring ---------------- */

async function route() {
  if (live) { show('listen'); return; }
  const hash = location.hash;
  let m;
  if ((m = hash.match(/^#([sg])-([a-z0-9]+)$/))) await showResults(m[1], m[2]);
  else if ((m = hash.match(/^#join-([a-z0-9]+)$/))) await showJoin(m[1]);
  else if (hash === '#map') await showMap();
  else await showHome();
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
window.addEventListener('online', () => { sharePending(); });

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
  sharePending();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(err => console.warn('Offline mode is off:', err));
})();

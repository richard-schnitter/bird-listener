#!/usr/bin/env node
/**
 * Download the BirdNET models this app runs, and prepare their label files.
 *
 * Everything comes from the BirdNET team's own GitHub repositories, at pinned
 * commits, and every file is checked against a pinned SHA-256 before it is used
 * (the same sources and hashes as the team's BirdBox Live web demo):
 *
 *   BirdNET+ V3.0 (audio model, 65 MB), its labels, score multipliers and taxonomy
 *       github.com/birdnet-team/birdnet-live-app
 *   BirdNET+ Geomodel V4.0 (which species to expect where and when, 9 MB)
 *       github.com/birdnet-team/geomodel, release v4.0
 *   A two-minute sample recording, for testing without a microphone
 *       github.com/birdnet-team/birdnet-website
 *
 * Written to models/:
 *   v3/birdnet-v3.onnx    the audio model, unchanged
 *   v3/labels.json        { classes, species: [[scientific, English, class]], blacklist }
 *   v3/names/<lang>.json  common names in other languages, aligned with labels.json
 *   v3/credits.json       photo credits [author, license, source], aligned with labels.json
 *   geo/geomodel-v4.onnx  the geomodel, unchanged
 *   geo/index.json        for each geomodel output, the audio model's label index (-1: none)
 *   sample/soundscape.flac
 *   MODEL_LICENSE, ACCEPTABLE_USE.md   the models' license (Apache-2.0) and use policy
 *   manifest.json         paths, sizes and hashes of what the app loads
 *
 * Usage: node tools/fetch-models.mjs
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.model-downloads');
const DIST = join(ROOT, 'models');

const LIVE_APP = 'birdnet-team/birdnet-live-app/c61c2ba5036d73f102cca9b54557184aee7dedab';
const WEBSITE = 'birdnet-team/birdnet-website/d70c211f91ba30b903d33466002fbacb78b181ec';
const GEO_RELEASE = 'https://github.com/birdnet-team/geomodel/releases/download/v4.0/';

const enc = path => path.split('/').map(encodeURIComponent).join('/');
const raw = (src, path) => `https://raw.githubusercontent.com/${src}/${enc(path)}`;
const lfs = (src, path) => `https://media.githubusercontent.com/media/${src}/${enc(path)}`;

const FILES = {
  v3Model: { name: 'birdnet-v3.onnx', url: lfs(LIVE_APP, 'assets/models/BirdNET+_V3.0_Global_10K_FP16_BNL.onnx'), sha256: 'fa5611f56f8f84c0f36d6a40aed1e21e3abcf67340779dca084f4cccab8d1231' },
  v3Labels: { name: 'v3-labels.csv', url: raw(LIVE_APP, 'assets/models/BirdNET+_V3.0_Global_10K_FP16_BNL_Labels.csv'), sha256: '755942fd8c919ed532b88604a01e402e61ecb951e12e5371f963b4793c22646d' },
  v3Blacklist: { name: 'v3-blacklist.json', url: raw(LIVE_APP, 'assets/models/BirdNET+_V3.0_Global_10K_FP16_BNL_ScoreBlacklist.json'), sha256: '015e4b70aac84519a4173b78e6485527e0d6d676e3346153cf81a5b1893ef3d6' },
  taxonomy: { name: 'taxonomy.csv', url: raw(LIVE_APP, 'assets/models/taxonomy.csv'), sha256: '7616d9a810e27ea8969f1bc9a205fae0d63c0500640ef0f199ce809a4639e4d2' },
  geoModel: { name: 'geomodel-v4.onnx', url: GEO_RELEASE + encodeURIComponent('BirdNET+_Geomodel_V4.0_Global_17K_INT8.onnx'), sha256: '2fb2e30c276dbc67015d1b89e2daf8726525a3bc834ee9d641650846e15b6641' },
  geoLabels: { name: 'geo-labels.txt', url: GEO_RELEASE + encodeURIComponent('BirdNET+_Geomodel_V4.0_Global_17K_Labels.txt'), sha256: 'd29ac5169565bc26c89ec406bc969937622f0e41500ef9a40b959a1ec5e83615' },
  sample: { name: 'soundscape.flac', url: raw(WEBSITE, 'public/audio/BirdNET_soundscape_32kHz.flac'), sha256: '50c09b9e683cfdf81c40a522c3d86317419a714591f073d80c2101f390527526' },
  // License texts: shipped next to the models, not executed or parsed
  modelLicense: { name: 'MODEL_LICENSE', url: raw(LIVE_APP, 'MODEL_LICENSE') },
  acceptableUse: { name: 'ACCEPTABLE_USE.md', url: raw(LIVE_APP, 'ACCEPTABLE_USE.md') },
};

const CLASS_ORDER = ['Aves', 'Amphibia', 'Insecta', 'Arachnida', 'Mammalia', 'Reptilia', 'Actinopterygii', 'Sound'];
const SOUND_GROUPS = new Set(['Anthropogenic', 'Geophony', 'Music']);
const MIN_NAME_COVERAGE = 0.4;

const sha256 = buf => createHash('sha256').update(buf).digest('hex');

async function download(file) {
  const dest = join(CACHE, file.name);
  if (existsSync(dest)) {
    const buf = readFileSync(dest);
    if (!file.sha256 || sha256(buf) === file.sha256) return buf;
  }
  process.stdout.write(`  ${file.name} ... `);
  const res = await fetch(file.url);
  if (!res.ok) throw new Error(`${file.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (file.sha256 && sha256(buf) !== file.sha256) {
    throw new Error(`${file.name}: SHA-256 mismatch (got ${sha256(buf)}, expected ${file.sha256})`);
  }
  writeFileSync(dest, buf);
  console.log(`${(buf.length / 1048576).toFixed(1)} MB${file.sha256 ? ', hash ok' : ''}`);
  return buf;
}

function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header, ...data] = rows;
  return data.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

function write(rel, data) {
  const path = join(DIST, rel);
  mkdirSync(dirname(path), { recursive: true });
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  writeFileSync(path, buf);
  return { path: rel, size: buf.length, sha256: sha256(buf) };
}

async function main() {
  console.log('Fetching the BirdNET models (models/)');
  mkdirSync(CACHE, { recursive: true });
  const got = {};
  for (const [key, file] of Object.entries(FILES)) got[key] = await download(file);

  // --- audio model labels ---------------------------------------------------
  const labels = parseCsv(got.v3Labels.toString('utf8'), ';');
  labels.forEach((l, i) => { if (+l.idx !== i) throw new Error(`labels: idx ${l.idx} at row ${i}`); });
  const groupOf = l => (SOUND_GROUPS.has(l.class) ? 'Sound' : l.class);
  const present = new Set(labels.map(groupOf));
  const classes = [...CLASS_ORDER.filter(c => present.has(c)), ...[...present].filter(c => !CLASS_ORDER.includes(c)).sort()];
  const species = labels.map(l => [l.sci_name, l.com_name || l.sci_name, classes.indexOf(groupOf(l))]);
  const byName = new Map(labels.map((l, i) => [l.com_name, i]));
  const blacklist = Object.entries(JSON.parse(got.v3Blacklist.toString('utf8')))
    .filter(([name, factor]) => byName.has(name) && factor >= 0 && factor <= 1)
    .map(([name, factor]) => [byName.get(name), factor]);

  const manifest = { v3: {}, geo: {}, sample: {} };
  manifest.v3.model = write('v3/birdnet-v3.onnx', got.v3Model);
  manifest.v3.labels = write('v3/labels.json', JSON.stringify({ classes, species, blacklist }));

  // --- names in other languages, and photo credits, from the taxonomy --------
  const taxonomy = parseCsv(got.taxonomy.toString('utf8'));
  const taxon = new Map(taxonomy.map(t => [t.birdnet_id, t]));
  manifest.v3.names = {};
  for (const column of Object.keys(taxonomy[0]).filter(c => c.startsWith('common_name_') && c !== 'common_name_alt' && c !== 'common_name_en')) {
    let found = 0;
    const list = labels.map(l => {
      const name = taxon.get(l.birdnet_id)?.[column] || '';
      if (name) found++;
      return name;
    });
    if (found / labels.length < MIN_NAME_COVERAGE) continue;
    const lang = column.slice('common_name_'.length);
    manifest.v3.names[lang] = write(`v3/names/${lang}.json`, JSON.stringify(list));
  }
  const credits = labels.map(l => {
    const t = taxon.get(l.birdnet_id);
    return t?.image_url ? [t.image_author || '', t.image_license || '', t.image_source || ''] : null;
  });
  manifest.v3.credits = write('v3/credits.json', JSON.stringify(credits));
  Object.assign(manifest.v3, { name: 'BirdNET+ V3.0 Global 10K', sampleRate: 32000, input: 'input', output: 'predictions', species: labels.length });

  // --- geomodel -------------------------------------------------------------
  const audioIndex = new Map(labels.map((l, i) => [l.birdnet_id, i]));
  const geoIndex = got.geoLabels.toString('utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const [id] = line.split('\t');
    return audioIndex.has(id) ? audioIndex.get(id) : -1;
  });
  manifest.geo.model = write('geo/geomodel-v4.onnx', got.geoModel);
  manifest.geo.index = write('geo/index.json', JSON.stringify(geoIndex));
  Object.assign(manifest.geo, {
    name: 'BirdNET+ Geomodel V4.0', input: 'input', output: 'probabilities',
    sessionConfig: { 'session.disable_quant_qdq': '1' },
  });

  // --- sample recording and license texts -------------------------------------
  manifest.sample.file = write('sample/soundscape.flac', got.sample);
  write('MODEL_LICENSE', got.modelLicense);
  write('ACCEPTABLE_USE.md', got.acceptableUse);
  write('manifest.json', JSON.stringify(manifest, null, 2));

  const mb = (manifest.v3.model.size + manifest.geo.model.size) / 1048576;
  console.log(`Models ready: ${mb.toFixed(1)} MB, ${labels.length} labels, ${Object.keys(manifest.v3.names).length + 1} name languages`);
}

main().catch(err => {
  console.error(`\nfetch-models: ${err.message}`);
  process.exit(1);
});

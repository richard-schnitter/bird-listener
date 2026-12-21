#!/usr/bin/env node
/**
 * Copy the two libraries the app uses from node_modules to vendor/, so the app
 * is a plain static site with nothing to build.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COPIES = [
  // ONNX Runtime Web (MIT), WASM backend only: runs the bird model
  ['onnxruntime-web/dist', 'onnxruntime-web', ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']],
  // Leaflet (BSD-2-Clause): the map
  ['leaflet/dist', 'leaflet', ['leaflet.js', 'leaflet.css']],
  ['leaflet', 'leaflet', ['LICENSE']],
];

for (const [from, to, files] of COPIES) {
  mkdirSync(join(ROOT, 'vendor', to), { recursive: true });
  for (const file of files) {
    copyFileSync(join(ROOT, 'node_modules', from, file), join(ROOT, 'vendor', to, file));
    console.log(`vendor/${to}/${file}`);
  }
}

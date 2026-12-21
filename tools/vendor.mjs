#!/usr/bin/env node
/**
 * Copy ONNX Runtime Web (MIT, WASM backend only) from node_modules to vendor/,
 * so the app is a plain static site with nothing to build.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FROM = join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
const TO = join(ROOT, 'vendor', 'onnxruntime-web');

mkdirSync(TO, { recursive: true });
for (const file of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  copyFileSync(join(FROM, file), join(TO, file));
  console.log(`vendor/onnxruntime-web/${file}`);
}

#!/usr/bin/env node
/**
 * A tiny static file server for trying the app on this computer:
 *   node tools/serve.mjs   ->   http://localhost:8123/
 * (The microphone only works on localhost or over HTTPS, so a phone needs the
 * app on an HTTPS address.)
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +process.env.PORT || 8123;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream',
  '.flac': 'audio/flac', '.wav': 'audio/wav', '.md': 'text/plain; charset=utf-8',
};
// Only the app's own folders are served
const PUBLIC = /^(index\.html|sw\.js|manifest\.webmanifest|icon\.svg|(js|css|vendor|models|illustrations)[\\/].+)$/;

createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, '');
  if (rel === '' || rel === '.') rel = 'index.html';
  const path = join(ROOT, rel);
  if (!path.startsWith(ROOT + sep) || !PUBLIC.test(rel) || !existsSync(path) || !statSync(path).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(path).toLowerCase()] || 'application/octet-stream',
    'Content-Length': statSync(path).size,
    'Cache-Control': 'no-cache',
  });
  createReadStream(path).pipe(res);
}).listen(PORT, () => console.log(`Bird Listener: http://localhost:${PORT}/`));

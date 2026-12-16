/**
 * Serves the built console (web/dist) on 127.0.0.1, for the Mac app, which has no dev server.
 * GET and HEAD only; nothing outside `root` is ever read.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.woff2': 'font/woff2',
};

/** @returns {Promise<{port: number, address: string, close: () => Promise<void>}>} */
export async function startConsoleServer({ root, port = 3000 }) {
  const base = path.resolve(root);
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return;
    }
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      rel = '\0';
    }
    if (rel.endsWith('/')) rel += 'index.html';
    // Resolve against the raw request path too: URL parsing drops "..", a raw client may not.
    const file = path.resolve(base, `.${rel}`);
    const rawPath = path.resolve(base, `.${(req.url.split('?')[0])}`);
    const inside = (p) => p === base || p.startsWith(`${base}${path.sep}`);
    if (rel.includes('\0') || !inside(file) || !inside(rawPath)) return notFound(res);
    try {
      const info = await stat(file);
      if (!info.isFile()) return notFound(res);
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': info.size,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      createReadStream(file).pipe(res);
    } catch {
      notFound(res);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    address: server.address().address,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}

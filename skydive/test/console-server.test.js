import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startConsoleServer } from '../src/console-server.js';

function site() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'console-root-'));
  writeFileSync(path.join(root, 'index.html'), '<h1>console</h1>');
  writeFileSync(path.join(root, 'settings.html'), '<h1>settings</h1>');
  mkdirSync(path.join(root, 'assets'));
  writeFileSync(path.join(root, 'assets', 'app.js'), 'export {}');
  writeFileSync(path.join(path.dirname(root), 'secret.txt'), 'nope');
  return root;
}

/** A raw request, so the path reaches the server exactly as written. */
const raw = (port, line) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
  let out = '';
  s.on('data', (d) => { out += d; });
  s.on('end', () => resolve(out));
});

test('serves the built console from 127.0.0.1 with the right types and nothing outside its folder', async () => {
  const server = await startConsoleServer({ root: site(), port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    assert.equal(await index.text(), '<h1>console</h1>');
    assert.equal(await (await fetch(`${base}/settings.html`)).text(), '<h1>settings</h1>');
    assert.match((await fetch(`${base}/assets/app.js`)).headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${base}/missing.js`)).status, 404);
    assert.match(await raw(server.port, 'GET /../secret.txt HTTP/1.1'), /^HTTP\/1.1 404/);
    assert.match(await raw(server.port, 'GET /%2e%2e/secret.txt HTTP/1.1'), /^HTTP\/1.1 404/);
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405);
    assert.equal(server.address, '127.0.0.1');
  } finally {
    await server.close();
  }
});

/**
 * A tiny local web site for the browser executor tests, on 127.0.0.1 and a free port.
 *
 *   /        heading, a "Search" text input, a "Submit" button that copies the input into #out,
 *            a link to /second, and enough height to scroll
 *   /second  a second page with its own heading
 */
import http from 'node:http';

const HOME = `<!doctype html>
<html><head><meta charset="utf-8"><title>Skydive test site</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  main { padding: 24px; height: 3000px; }
  input, button { font-size: 18px; padding: 6px 10px; }
</style></head>
<body><main>
  <h1>Skydive test site</h1>
  <input id="q" type="text" placeholder="Search">
  <button id="submit" type="button" onclick="document.querySelector('#out').textContent = document.querySelector('#q').value">Submit</button>
  <p id="out"></p>
  <p><a href="/second">Second page</a></p>
</main></body></html>`;

const SECOND = `<!doctype html>
<html><head><meta charset="utf-8"><title>Second page</title></head>
<body><h1>Second page</h1><a href="/">Home</a></body></html>`;

/** @returns {Promise<{url: string, close(): Promise<void>}>} `url` has no trailing slash. */
export async function startTestSite() {
  const server = http.createServer((req, res) => {
    const page = req.url === '/' ? HOME : req.url === '/second' ? SECOND : null;
    if (!page) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

// Serves the built Storybook to the screenshot tests (playwright.visual.config.ts).
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../apps/web/storybook-static', import.meta.url));
const types = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

createServer((request, response) => {
  let file;
  try {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    file = normalize(join(root, decodeURIComponent(pathname)));
    if (file.includes('\0')) throw new Error('null byte');
  } catch {
    // A malformed address or escape (`/%zz`, `/%00`).
    response.writeHead(400).end();
    return;
  }
  if (!file.startsWith(root + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(response);
}).listen(Number(process.env.VISUAL_PORT ?? 6007), '127.0.0.1');

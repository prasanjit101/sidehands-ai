// Deterministic fixture server for e2e tests (spec §16.1: local test server is tooling, never a
// production requirement). Loopback only. One port serves two origins: http://127.0.0.1:<port>
// (primary) and http://localhost:<port> (cross-origin and cross-site, so its iframes are OOPIFs).

import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
};

export interface FixtureServer {
  /** http://127.0.0.1:<port> */
  base: string;
  /** http://localhost:<port> — a different site from `base`. */
  crossBase: string;
  close(): Promise<void>;
}

export async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    // Network probe endpoint: lets tests observe requests via Network.requestWillBeSent.
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, path: url.pathname, query: url.search }));
      return;
    }
    try {
      const rel = normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, '');
      const file = join(ROOT, rel);
      // Path traversal guard: only files inside fixtures/.
      if (!file.startsWith(ROOT)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('fixture server has no port');
  return {
    base: `http://127.0.0.1:${addr.port}`,
    crossBase: `http://localhost:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Playwright globalSetup: start the server and hand its origins to workers via env. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const server = await startFixtureServer(Number(process.env.E2E_PORT ?? 0));
  process.env.E2E_BASE = server.base;
  process.env.E2E_CROSS_BASE = server.crossBase;
  return server.close;
}

// `node tests/e2e/fixture-server.ts` serves the fixtures for manual checks in a real Chrome.
if (import.meta.main) {
  const server = await startFixtureServer(Number(process.env.E2E_PORT ?? 4517));
  console.log(`fixtures: ${server.base}/  (cross-site: ${server.crossBase}/)`);
}

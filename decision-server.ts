import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, closeSync, createReadStream, fstatSync, openSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection, createServer as createControl } from 'node:net';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { assetTypes, escapeHtml, formLimit, labelsFor, parseSubmission } from './decision-page.ts';
import { type BuiltInConfig, decisionConfig, decisionLockPort, external, formName, mkdir, pageSlugs, pruneDecisions, publicDir, readOutcome, readPage, saveOutcome, serverBase } from './decision-store.ts';

const mediaName = /^media-[1-9]\d*\.[a-z0-9]+$/;
const security = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const response = (res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, { ...security, 'Content-Type': type });
  res.end(body);
};
const rejectBody = (req: IncomingMessage, res: ServerResponse, status: number, why: string) => {
  res.setHeader('Connection', 'close');
  req.resume();
  response(res, status, why);
};

function range(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || size === 0 || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || start > end || start >= size) return;
  return { start, end };
}

function serveFile(req: IncomingMessage, res: ServerResponse, path: string, type: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return response(res, 404, 'Not found.');
    const bytes = req.headers.range && type.startsWith('video/') ? range(req.headers.range, stat.size) : undefined;
    if (req.headers.range && type.startsWith('video/') && !bytes) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      return response(res, 416, 'Invalid media range.');
    }
    res.writeHead(bytes ? 206 : 200, { ...security, 'Content-Type': type,
      'Content-Length': bytes ? bytes.end - bytes.start + 1 : stat.size,
      ...(type.startsWith('video/') ? { 'Accept-Ranges': 'bytes' } : {}),
      ...(bytes ? { 'Content-Range': `bytes ${bytes.start}-${bytes.end}/${stat.size}` } : {}),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(path, { fd, ...bytes });
    fd = undefined;
    stream.on('error', () => res.destroy());
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  } catch { if (res.headersSent) res.destroy(); else response(res, 404, 'Not found.'); }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function decisionHandler(root: string, config: BuiltInConfig) {
  const url = new URL(serverBase(config));
  const prefix = url.pathname.replace(/\/$/, '');
  const origins = new Set([url.origin, new URL(serverBase({ bind: config.bind, port: config.port })).origin]);
  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split('?', 1)[0] ?? '';
    const relative = prefix && path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
    // Match the raw target: URL normalization must not turn a traversal into a permitted path.
    const route = /^\/([a-f0-9]{32})(\/([a-z0-9.-]*))?$/.exec(relative);
    if (!route) return response(res, 404, 'Page not found.');
    const [, slug, slash, asset] = route;
    const manifest = readPage(root, slug);
    if (!manifest || !('builtIn' in manifest.transport)) return response(res, 404, 'Page not found.');
    const get = req.method === 'GET' || req.method === 'HEAD';
    const outcome = readOutcome(root, slug);
    if (asset === 'answers.json' && get) {
      if (!outcome) return response(res, 404, 'No answers.');
      return response(res, 200, JSON.stringify(outcome), 'application/json; charset=utf-8');
    }
    if (outcome !== undefined) return response(res, 410, 'This decision page is finished.');
    if (asset === 'answers' && req.method === 'POST') {
      if (!req.headers.origin || !origins.has(req.headers.origin)) return rejectBody(req, res, 403, 'Invalid form origin.');
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return rejectBody(req, res, 415, 'Expected a URL-encoded form.');
      if (Number(req.headers['content-length']) > formLimit) return rejectBody(req, res, 413, 'Answers exceed 32 KB.');
      const chunks: Buffer[] = [];
      let size = 0;
      // Do not destroy the incoming stream on break: the browser still needs the 413 response.
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        if ((size += chunk.length) > formLimit) return rejectBody(req, res, 413, 'Answers exceed 32 KB.');
        chunks.push(chunk);
      }
      let answers;
      try { answers = parseSubmission(manifest.page, formName(slug), manifest.published, new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { return response(res, 400, 'Invalid or incomplete decision answers.'); }
      if (!saveOutcome(root, slug, answers)) return response(res, 410, 'This decision page is finished.');
      const lang = manifest.page.language;
      const saved = labelsFor(lang)[5];
      return response(res, 200, `<!doctype html><html lang="${escapeHtml(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${saved}</title><p>${saved}</p></html>`, 'text/html; charset=utf-8');
    }
    if (!get) { res.setHeader('Allow', asset === 'answers' ? 'POST' : 'GET, HEAD'); return response(res, 405, 'Method not allowed.'); }
    if (!slash) { res.writeHead(308, { ...security, Location: `${prefix}/${slug}/` }); res.end(); return; }
    const dir = publicDir(root, slug);
    if (!asset) return serveFile(req, res, join(dir, 'index.html'), 'text/html; charset=utf-8');
    if (mediaName.test(asset) && manifest.page.questions.some(q => q.visuals.some(v => v.name === asset))) return serveFile(req, res, join(dir, asset), assetTypes[extname(asset)]);
    return response(res, 404, 'File not found.');
  };
}

export function decisionServer(root: string, config: BuiltInConfig, idleMs = 30_000, checkMs = 1000) {
  const handler = decisionHandler(root, config);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 8192 }, (req, res) => {
    void handler(req, res).catch(() => { if (res.headersSent) res.destroy(); else response(res, 500, 'Could not process decision request.'); });
  });
  server.setTimeout(15_000, socket => socket.destroy());
  const pending = () => pageSlugs(root).some(slug => {
    try {
      const manifest = readPage(root, slug);
      return manifest && 'builtIn' in manifest.transport && readOutcome(root, slug) === undefined;
    } catch { return false; }
  });
  let emptySince = Date.now();
  const tick = setInterval(() => {
    try {
      if (pending()) emptySince = Date.now();
      else if (Date.now() - emptySince >= idleMs) { server.close(); server.closeAllConnections(); }
    } catch { /* Retry the scan on a transient filesystem failure. */ }
  }, checkMs).unref();
  server.once('close', () => clearInterval(tick));
  return server;
}

const identity = (root: string, config: BuiltInConfig) => createHash('sha256').update(JSON.stringify(['pi-team-decision-v1', root, config.bind, config.port, config.publicUrl])).digest('hex');
const health = () => new Promise<string>(resolve => {
  const socket = createConnection({ host: '127.0.0.1', port: decisionLockPort });
  let value = '';
  const done = () => { socket.destroy(); resolve(value); };
  socket.setTimeout(250, done).on('error', done).on('end', done);
  socket.on('data', data => { value += data.toString('utf8'); if (value.length > 64) done(); });
});

export async function ensureDecisionServer(root: string, config: BuiltInConfig) {
  mkdir(root);
  const real = realpathSync(root);
  const expected = identity(real, config);
  const found = await health();
  if (found === expected) return;
  if (found) throw new Error('Another pi-team decision server is active with a different configuration or data directory.');
  // The daemon holds the exclusive loopback control port for its lifetime, not a PID file.
  // Concurrent launches race on bind, and losing sessions reuse the matching winner.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve-decisions', real, JSON.stringify(config)], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  let failure: Error | undefined;
  child.on('error', e => { failure = e; });
  child.unref();
  const until = Date.now() + 4000;
  do {
    if (failure) throw failure;
    await sleep(75);
    const found = await health();
    if (found === expected) return;
    if (found) throw new Error('Another pi-team decision server is active with a different configuration or data directory.');
  } while (Date.now() < until);
  throw new Error(`Decision server did not start. Check that ${config.bind}:${config.port} and loopback control port ${decisionLockPort} are available.`);
}

async function daemon(root: string, config: BuiltInConfig) {
  let ready = false;
  const control = createControl(socket => { socket.on('error', () => {}); socket.end(ready ? identity(root, config) : ''); });
  const listen = (server: ReturnType<typeof createControl>, port: number, host: string) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => { server.removeListener('error', reject); resolve(); });
  });
  await listen(control, decisionLockPort, '127.0.0.1');
  try {
    pruneDecisions(root);
    const server = decisionServer(root, config);
    server.once('close', () => { ready = false; control.close(); });
    await listen(server, config.port, config.bind);
    ready = true;
  } catch (e) { control.close(); throw e; }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--serve-decisions') {
  try {
    const config = decisionConfig(JSON.parse(process.argv[4]));
    if (external(config)) throw new Error('Expected built-in decision server configuration.');
    await daemon(process.argv[3], config);
  } catch (e) { console.error(String(e)); process.exitCode = 1; }
}

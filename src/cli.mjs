#!/usr/bin/env node
import { open } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Catalog } from './catalog.mjs';
import { createServer, NotReady } from './server.mjs';

const USAGE = `Usage:
  node src/cli.mjs --config sources.json [--refresh-seconds N]
  node src/cli.mjs --config sources.json --check
  node src/cli.mjs --config sources.json --http [--port 3333] [--refresh-seconds N]
stdio is the default. --http requires SKILLS_MCP_HTTP_TOKEN (32+ characters) and binds only to 127.0.0.1.
Set GITHUB_TOKEN only if needed for configured sources. --refresh-seconds defaults to 0 (manual); SIGHUP refreshes without reloading the config.`;
class LocalError extends Error {}
const log = message => process.stderr.write('[github-skills-mcp] ' + message + '\n');
const maxBody = 64 * 1024;
function number(value, min, max, field) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min || +value > max) throw new LocalError(field + ' must be an integer from ' + min + ' to ' + max);
  return +value;
}
async function configFrom(path) {
  const fh = await open(path, 'r').catch(() => { throw new LocalError('Could not open the config file. Pass --config with its absolute path.'); });
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 128 * 1024) throw new LocalError('Config must be a regular JSON file of at most 128 KiB.');
    const bytes = Buffer.alloc(128 * 1024 + 1);
    let len = 0;
    while (len < bytes.length) {
      const { bytesRead } = await fh.read(bytes, len, bytes.length - len, null);
      if (!bytesRead) break;
      len += bytesRead;
    }
    if (len >= bytes.length) throw new LocalError('Config exceeds 128 KiB.');
    try { return JSON.parse(bytes.toString('utf8', 0, len)); } catch { throw new LocalError('Config is not valid JSON.'); }
  } finally { await fh.close(); }
}
function jsonError(res, status, message, code = -32000) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 405 ? { Allow: 'POST' } : {}), ...(status === 401 ? { 'WWW-Authenticate': 'Bearer realm="local-skills"' } : {}) });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0, chunks = [];
    req.on('aborted', () => reject(400));
    req.on('error', () => reject(400));
    req.on('data', chunk => {
      n += chunk.length;
      if (n > maxBody) { chunks = []; reject(413); }
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (n > maxBody) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(400); }
    });
  });
}
const digest = s => createHash('sha256').update(s).digest();
async function listen(catalog, port, token) {
  const allowedHost = '127.0.0.1:' + port;
  const expected = digest('Bearer ' + token);
  const srv = httpServer({ maxHeaderSize: 16 * 1024, requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host !== allowedHost || (req.headers.origin !== undefined && req.headers.origin !== 'http://' + allowedHost)) return jsonError(res, 403, 'Host or origin is not allowed.');
    if (req.url !== '/mcp') return jsonError(res, 404, 'Not found.');
    if (!timingSafeEqual(expected, digest(req.headers.authorization || ''))) return jsonError(res, 401, 'Authentication required.');
    if (req.method !== 'POST') return jsonError(res, 405, 'This stateless MCP endpoint accepts POST only.');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) return jsonError(res, 415, 'Expected uncompressed application/json.');
    if (Number(req.headers['content-length']) > maxBody) return jsonError(res, 413, 'Request too large.');
    let payload;
    try { payload = await readBody(req); } catch (status) { if (!res.destroyed) jsonError(res, status, status === 413 ? 'Request too large.' : 'Invalid JSON.', -32700); return; }
    if (Array.isArray(payload)) return jsonError(res, 400, 'Send one JSON-RPC message per request; batches are not supported.', -32600);
    const mcp = createServer(catalog);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void mcp.close().catch(() => {}); });
    try { await mcp.connect(transport); await transport.handleRequest(req, res, payload); }
    catch { if (!res.headersSent && !res.destroyed) jsonError(res, 500, 'MCP request failed.', -32603); }
  });
  srv.maxConnections = 64;
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', resolve); });
  log('Streamable HTTP listening at http://' + allowedHost + '/mcp (local bearer authentication required).');
  return async () => { srv.closeAllConnections(); await new Promise(resolve => srv.close(resolve)); };
}
function refreshFailure(error) {
  // Do not print fetched file contents, config secrets, or authenticated URLs.
  const m = String(error?.message || '');
  const status = m.match(/\b(401|403|404|409|422|429|5\d\d)\b/)?.[1];
  if (status) return 'GitHub returned HTTP ' + status + '; check the repo/ref, access token and rate limits.';
  return 'Check source IDs, repository/ref/path settings, SKILL.md validity, network access and GitHub API limits.';
}
async function main() {
  let flags;
  try {
    flags = parseArgs({ strict: true, allowPositionals: false, options: {
      config: { type: 'string' }, http: { type: 'boolean' }, port: { type: 'string' },
      'refresh-seconds': { type: 'string' }, check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    } }).values;
  } catch { throw new LocalError('Unknown option or missing option value. Use --help.'); }
  if (flags.help) { process.stdout.write(USAGE + '\n'); return; }
  if (!flags.config) throw new LocalError('Missing --config. Use --help.');
  if (flags.port !== undefined && !flags.http) throw new LocalError('--port requires --http.');
  if (flags.check && flags.http) throw new LocalError('--check cannot be combined with --http.');
  const port = number(flags.port ?? '3333', 1, 65535, '--port');
  const interval = number(flags['refresh-seconds'] ?? '0', 0, 86400, '--refresh-seconds');
  if (interval && interval < 60) throw new LocalError('Use at least 60 seconds between refreshes (0 disables).');
  const token = process.env.SKILLS_MCP_HTTP_TOKEN || '';
  if (flags.http && (token.length < 32 || token.length > 1024 || !/^[\x21-\x7e]+$/.test(token))) throw new LocalError('--http needs a separate random SKILLS_MCP_HTTP_TOKEN of 32–1024 printable non-space ASCII characters.');
  if (flags.http && process.env.GITHUB_TOKEN && token === process.env.GITHUB_TOKEN) throw new LocalError('Use a separate MCP bearer token, never a GitHub credential.');
  const config = await configFrom(flags.config);
  let catalog;
  try { catalog = new Catalog(config); } catch { throw new LocalError('Invalid catalog configuration. Check the example source schema.'); }
  if (flags.check) {
    try {
      const summary = await catalog.refresh();
      process.stdout.write(JSON.stringify({ ok: true, ...summary }) + '\n');
    } catch (err) { throw new LocalError('Catalog check failed. ' + refreshFailure(err)); }
    return;
  }
  let ready = false, failed = false, active = null;
  const refresh = () => {
    if (active) return active;
    active = Promise.resolve().then(() => catalog.refresh()).then(() => {
      ready = true; failed = false; log('Catalog ready.');
    }, err => {
      failed = true; log('Refresh failed; ' + (ready ? 'serving previous snapshot. ' : 'no snapshot available. ') + refreshFailure(err));
    }).finally(() => { active = null; });
    return active;
  };
  const gate = async () => {
    // Allow protocol initialization immediately. Small catalogs often finish before first tool call.
    if (!ready && active) await Promise.race([active, sleep(5000, null, { ref: false })]);
    if (!ready) throw new NotReady(failed ? 'Catalog unavailable. Check server stderr; correct the source and restart or retry refresh with SIGHUP.' : 'Catalog is still indexing. Retry shortly.');
  };
  const guarded = Object.fromEntries(['search', 'get', 'read'].map(name => [name, async (...args) => { await gate(); return catalog[name](...args); }]));
  const initial = refresh();
  const timer = interval ? setInterval(refresh, interval * 1000).unref() : null;
  let close;
  if (flags.http) close = await listen(guarded, port, token);
  else {
    const server = createServer(guarded);
    await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: maxBody }));
    close = () => server.close();
  }
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; if (timer) clearInterval(timer); try { await close(); } finally { process.exit(0); } };
  process.on('SIGHUP', refresh);
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  if (!flags.http) process.stdin.once('end', stop);
  await initial;
}
main().catch(err => { log(err instanceof LocalError ? err.message : 'Startup failed; verify local port availability, readable config and dependencies.'); process.exitCode = 1; });

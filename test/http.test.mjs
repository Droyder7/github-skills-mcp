import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import test from 'node:test';

const origin = 'https://skills.example.com:8443';
const token = randomBytes(32).toString('hex');
const env = { SKILLS_MCP_PUBLIC_ORIGIN: origin, SKILLS_MCP_HTTP_TOKEN: token };
// Keep startup indexing offline. MCP initialization and tool discovery work before a snapshot exists.
const offline = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => new Response(null, {status: 503})');
const args = ['--import', offline, 'src/cli.mjs', '--config', 'skills.example.json'];

test('hosted mode rejects ambiguous flags, unsafe origins and missing or reused tokens', () => {
  for (const [flags, overrides, expected] of [
    [['--http'], {}, /Choose either/],
    [['--check'], {}, /cannot be combined/],
    [[], { SKILLS_MCP_PUBLIC_ORIGIN: '' }, /HTTPS origin/],
    [[], { SKILLS_MCP_PUBLIC_ORIGIN: 'http://skills.example.com' }, /HTTPS origin/],
    [[], { SKILLS_MCP_PUBLIC_ORIGIN: origin + '/mcp' }, /HTTPS origin/],
    [[], { SKILLS_MCP_PUBLIC_ORIGIN: 'https://*.example.com' }, /HTTPS origin/],
    [[], { SKILLS_MCP_HTTP_TOKEN: '' }, /SKILLS_MCP_HTTP_TOKEN/],
    [[], { SKILLS_MCP_HTTP_TOKEN: 'short' }, /SKILLS_MCP_HTTP_TOKEN/],
    [[], { GITHUB_TOKEN: token }, /separate MCP bearer token/],
  ]) {
    const result = spawnSync(process.execPath, [...args, '--hosted', ...flags], {
      env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.ok(!result.stderr.includes(token));
  }
});

async function start(t, hosted) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = String(socket.address().port);
  await new Promise(resolve => socket.close(resolve));
  const flags = hosted ? ['--hosted'] : ['--http', '--port', port];
  const child = spawn(process.execPath, [...args, ...flags], {
    env: { ...env, PORT: port }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 10000,
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  let log = '';
  for await (const chunk of child.stderr.iterator({ destroyOnReturn: false })) {
    log += chunk;
    if (log.includes('Streamable HTTP listening')) break;
  }
  assert.ok(log.includes('listening on ' + (hosted ? '0.0.0.0:' : '127.0.0.1:') + port), log);
  return port;
}

function listTools(port, headers) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method: 'POST', path: '/mcp',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}

test('hosted MCP requires the configured authority, HTTPS proxy and bearer token', async t => {
  const port = await start(t, true);
  const headers = { Host: new URL(origin).host, Authorization: 'Bearer ' + token };
  assert.equal((await listTools(port, headers)).status, 403);
  headers['X-Forwarded-Proto'] = 'https';
  for (const [overrides, status] of [
    [{ 'X-Forwarded-Proto': 'http' }, 403],
    [{ Host: 'other.example.com', 'X-Forwarded-Host': headers.Host }, 403],
    [{ Origin: 'https://other.example.com' }, 403],
    [{ Origin: 'null' }, 403],
    [{ Authorization: '' }, 401],
    [{ Authorization: 'Bearer wrong' }, 401],
  ]) {
    assert.equal((await listTools(port, { ...headers, ...overrides })).status, status);
  }
  for (const extra of [{}, { Origin: origin }]) {
    const response = await listTools(port, { ...headers, ...extra });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).result.tools.length, 3);
  }
});

test('local HTTP stays loopback-only even with hosted environment variables', async t => {
  const port = await start(t, false);
  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await listTools(port, headers)).status, 200);
  assert.equal((await listTools(port, { ...headers, Origin: origin })).status, 403);
  assert.equal((await listTools(port, { ...headers, Host: new URL(origin).host, 'X-Forwarded-Proto': 'https' })).status, 403);
});

import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { MAX_SOURCES } from './starred.mjs';

const CACHE_VERSION = 1;
const DEFAULT_MAX_AGE_SECONDS = 86400;
const MAX_FILE_BYTES = 160 * 1024 * 1024;
const MAX_TOTAL_BYTES = 320 * 1024 * 1024;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const FILE_RE = /^snapshot-([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSlug(value) {
  return typeof value === 'string' && value.length <= 64 && SLUG_RE.test(value);
}

function fileIdFromName(name) {
  const match = FILE_RE.exec(name);
  if (!match || match[1].length > 64) return null;
  return match[1];
}

export function cacheSettings(value) {
  if (value === undefined) return undefined;
  if (
    !isPlainObject(value) ||
    Object.keys(value).some(key => key !== 'directory' && key !== 'maxAgeSeconds')
  ) {
    throw new Error('Expected a cache configuration object.');
  }
  const { directory, maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS } = value;
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('Cache directory must be a nonempty string.');
  }
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1) {
    throw new Error('Cache maxAgeSeconds must be a positive integer.');
  }
  return { directory, maxAgeSeconds };
}

async function readBoundedFile(filePath, maxBytes) {
  let fh;
  try {
    fh = await open(filePath, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (
      err?.code === 'ENOENT' ||
      err?.code === 'ELOOP' ||
      err?.code === 'ENOTDIR' ||
      err?.code === 'EISDIR'
    ) {
      return null;
    }
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const expectedSize = Number(st.size);
    const chunkSize = Math.min(Math.max(expectedSize + 1, 4096), 1024 * 1024);
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks = [];
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { bytes, stat: st };
  } finally {
    await fh.close();
  }
}

async function writeAtomicFile(dir, destPath, bytes) {
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  let fh;
  try {
    fh = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o600,
    );
    await fh.writeFile(bytes);
    await fh.chmod(0o600);
    await fh.close();
    fh = undefined;
    await rename(tmpPath, destPath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// Bind the entire snapshot (including asset SHAs) to this configuration and
// credential. A corrupt file must never redirect a subsequent authenticated read.
function snapshotTag(fingerprint, snapshot) {
  return createHmac('sha256', fingerprint).update(JSON.stringify(snapshot)).digest('hex');
}

function parseSnapshotEnvelope(bytes, expectedId, expectedFingerprint, nowMs, maxAgeMs) {
  let parsed;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isPlainObject(parsed) ||
    Object.keys(parsed).some(k => k !== 'version' && k !== 'tag' && k !== 'snapshot') ||
    parsed.version !== CACHE_VERSION ||
    typeof parsed.tag !== 'string'
  ) {
    return null;
  }
  const snap = parsed.snapshot;
  if (
    !isPlainObject(snap) ||
    !isSlug(snap.id) ||
    snap.id !== expectedId ||
    !Number.isSafeInteger(snap.checkedAt) ||
    snap.checkedAt < 0
  ) {
    return null;
  }
  if (snap.checkedAt > nowMs || nowMs - snap.checkedAt > maxAgeMs) {
    return null;
  }
  try { return parsed.tag === snapshotTag(expectedFingerprint, snap) ? snap : null; }
  catch { return null; }
}

export class SnapshotStore {
  #directory;
  #maxAgeMs;
  #fingerprint;
  #now;
  #pending = Promise.resolve();

  constructor(settings, fingerprint, { now = Date.now } = {}) {
    const valid = cacheSettings(settings);
    if (!valid) throw new Error('Cache settings are required.');
    if (typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint)) {
      throw new Error('Cache fingerprint must be a 64-character lowercase sha256 hex string.');
    }
    if (typeof now !== 'function') {
      throw new Error('Clock function must be a function.');
    }
    this.#directory = resolve(valid.directory);
    this.#maxAgeMs = valid.maxAgeSeconds * 1000;
    this.#fingerprint = fingerprint;
    this.#now = now;
  }

  #enqueue(task) {
    const run = this.#pending.then(task, task);
    this.#pending = run.catch(() => {});
    return run;
  }

  async #files() {
    const stat = await lstat(this.#directory);
    if (!stat.isDirectory()) throw new Error('Cache directory must be a real directory.');
    const names = [];
    for await (const entry of await opendir(this.#directory)) {
      if (fileIdFromName(entry.name) && (entry.isFile() || entry.isSymbolicLink())) names.push(entry.name);
    }
    return names.sort();
  }

  async load() {
    let files;
    try { files = await this.#files(); }
    catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    if (files.length > MAX_SOURCES) return [];
    const snapshots = [];
    let remaining = MAX_TOTAL_BYTES;
    for (const name of files) {
      const file = await readBoundedFile(join(this.#directory, name), Math.min(MAX_FILE_BYTES, remaining));
      if (!file) continue;
      remaining -= file.bytes.length;
      const snap = parseSnapshotEnvelope(file.bytes, fileIdFromName(name), this.#fingerprint, this.#now(), this.#maxAgeMs);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  // Evict individual revoked sources without waiting for an entire replacement set.
  async remove(id) {
    if (!isSlug(id)) throw new Error('Invalid snapshot id.');
    return this.#enqueue(async () => {
      try {
        const stat = await lstat(this.#directory);
        if (!stat.isDirectory()) throw new Error('Cache directory must be a real directory.');
        await unlink(join(this.#directory, `snapshot-${id}.json`));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    });
  }

  async save(snapshots) {
    if (!Array.isArray(snapshots)) {
      throw new Error('Snapshots must be an array.');
    }
    if (snapshots.length > MAX_SOURCES) {
      throw new Error(`Cannot store more than ${MAX_SOURCES} snapshots.`);
    }

    const seen = new Set();

    for (const snapshot of snapshots) {
      if (!isPlainObject(snapshot) || typeof snapshot.toJSON === 'function') {
        throw new Error('Each snapshot must be a plain JSON object.');
      }
      if (!isSlug(snapshot.id)) {
        throw new Error('Snapshot id must be a lowercase slug of at most 64 characters.');
      }
      if (seen.has(snapshot.id)) {
        throw new Error(`Duplicate snapshot id: ${snapshot.id}`);
      }
      if (!Number.isSafeInteger(snapshot.checkedAt) || snapshot.checkedAt < 0) {
        throw new Error('Snapshot checkedAt must be a non-negative integer UTC epoch timestamp.');
      }
      seen.add(snapshot.id);
    }

    return this.#enqueue(async () => {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      const files = await this.#files();
      // Stale sources must not reappear after removal or revocation, even if a later write fails.
      for (const name of files) {
        if (!seen.has(fileIdFromName(name))) await unlink(join(this.#directory, name));
      }
      let remaining = MAX_TOTAL_BYTES;
      for (const snapshot of snapshots) {
        const dest = join(this.#directory, `snapshot-${snapshot.id}.json`);
        const bytes = Buffer.from(JSON.stringify({
          version: CACHE_VERSION, tag: snapshotTag(this.#fingerprint, snapshot), snapshot,
        }));
        if (bytes.length > Math.min(MAX_FILE_BYTES, remaining)) throw new Error('Snapshot byte budget exceeded.');
        remaining -= bytes.length;
        const current = await readBoundedFile(dest, bytes.length);
        if (current && (current.stat.mode & 0o777) === 0o600 && current.bytes.equals(bytes)) continue;
        await writeAtomicFile(this.#directory, dest, bytes);
      }
    });
  }
}

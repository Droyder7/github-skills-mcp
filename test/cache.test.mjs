import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SnapshotStore, cacheSettings } from '../src/cache.mjs';

const FP_A = createHash('sha256').update('config-a').digest('hex');
const FP_B = createHash('sha256').update('config-b').digest('hex');

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'github-skills-cache-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('cacheSettings returns undefined when absent and validates directory, maxAgeSeconds, and keys', () => {
  assert.equal(cacheSettings(undefined), undefined);
  assert.deepEqual(cacheSettings({ directory: '/tmp/skills-cache' }), {
    directory: '/tmp/skills-cache',
    maxAgeSeconds: 86400,
  });
  assert.deepEqual(cacheSettings({ directory: '/tmp/skills-cache', maxAgeSeconds: 300 }), {
    directory: '/tmp/skills-cache',
    maxAgeSeconds: 300,
  });
  assert.deepEqual(cacheSettings({ directory: './rel-cache', maxAgeSeconds: undefined }), {
    directory: './rel-cache',
    maxAgeSeconds: 86400,
  });

  for (const invalid of [
    null,
    'dir',
    123,
    [],
    {},
    { directory: '' },
    { directory: '   ' },
    { directory: '/tmp/bad\0dir' },
    { directory: 42 },
    { directory: '/tmp/c', maxAgeSeconds: 0 },
    { directory: '/tmp/c', maxAgeSeconds: -10 },
    { directory: '/tmp/c', maxAgeSeconds: 1.5 },
    { directory: '/tmp/c', maxAgeSeconds: '60' },
    { directory: '/tmp/c', maxAgeSeconds: null },
    { directory: '/tmp/c', maxAgeSeconds: Number.POSITIVE_INFINITY },
    { directory: '/tmp/c', extra: true },
  ]) {
    assert.throws(() => cacheSettings(invalid));
  }
});

test('SnapshotStore constructor validates settings and 64-char lowercase sha256 fingerprint', async (t) => {
  const dir = await makeTempDir(t);
  const settings = { directory: dir, maxAgeSeconds: 60 };

  assert.throws(() => new SnapshotStore(undefined, FP_A));
  assert.throws(() => new SnapshotStore({ directory: '' }, FP_A));
  assert.throws(() => new SnapshotStore(settings, undefined));
  assert.throws(() => new SnapshotStore(settings, FP_A.toUpperCase()));
  assert.throws(() => new SnapshotStore(settings, FP_A.slice(0, 63)));
  assert.throws(() => new SnapshotStore(settings, `${FP_A}0`));
  assert.throws(() => new SnapshotStore(settings, 'g'.repeat(64)));

  const store = new SnapshotStore(settings, FP_A);
  assert.deepEqual(await store.load(), []);
});

test('targeted eviction is ordered after saves, idempotent and restricted to managed files', async t => {
  const root = await makeTempDir(t);
  const directory = join(root, 'cache');
  const store = new SnapshotStore({ directory }, FP_A);
  await store.remove('a');
  const entries = ['a','b'].map(id => ({ id, checkedAt: Date.now() }));
  await Promise.all([store.save(entries), store.remove('a')]);
  await store.remove('a');
  await assert.rejects(store.remove('../b'), /Invalid snapshot/);
  const link = join(root, 'link');
  await symlink(directory, link);
  await assert.rejects(new SnapshotStore({ directory: link }, FP_A).remove('b'), /real directory/);
  assert.deepEqual(await store.load(), [entries[1]]);
});

test('load returns [] on absent directory and save/load roundtrips versioned per-source JSON with owner-only perms', async (t) => {
  const root = await makeTempDir(t);
  const cacheDir = join(root, 'nested', 'cache');
  let now = 1_700_000_100_000;
  const store = new SnapshotStore({ directory: cacheDir, maxAgeSeconds: 600 }, FP_A, {
    now: () => now,
  });

  assert.deepEqual(await store.load(), []);

  const input = [
    { id: 'zeta-source', checkedAt: now - 5_000, commit: 'abc', skills: [{ name: 'one' }] },
    { id: 'alpha-1', checkedAt: now - 10_000, commit: 'def', skills: [] },
  ];
  const before = structuredClone(input);
  await store.save(input);
  assert.deepEqual(input, before);

  const dirStat = await stat(cacheDir);
  assert.equal(dirStat.mode & 0o777, 0o700);

  const files = (await readdir(cacheDir)).sort();
  assert.deepEqual(files, ['snapshot-alpha-1.json', 'snapshot-zeta-source.json']);

  for (const name of files) {
    const filePath = join(cacheDir, name);
    const st = await stat(filePath);
    assert.equal(st.mode & 0o777, 0o600);
    const envelope = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(envelope.version, 1);
    assert.match(envelope.tag, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(envelope).includes(FP_A));
    assert.ok(envelope.snapshot);
  }

  now += 1_000;
  const loaded = await store.load();
  assert.deepEqual(loaded, [input[1], input[0]]);
  // Original checkedAt timestamps are preserved rather than overwritten.
  assert.equal(loaded[0].checkedAt, 1_700_000_090_000);
  assert.equal(loaded[1].checkedAt, 1_700_000_095_000);
});

test('save replaces the snapshot set, removes stale entries, and preserves unrelated files', async (t) => {
  const dir = await makeTempDir(t);
  const now = 1_700_000_000_000;
  const store = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });

  const unrelatedTxt = join(dir, 'notes.txt');
  const unrelatedJson = join(dir, 'other.json');
  const unrelatedSubdir = join(dir, 'extra-dir');
  await writeFile(unrelatedTxt, 'keep me\n');
  await writeFile(unrelatedJson, '{"keep":true}\n');
  await mkdir(unrelatedSubdir);

  await store.save([
    { id: 'source-a', checkedAt: now - 1000, data: 1 },
    { id: 'source-b', checkedAt: now - 2000, data: 2 },
  ]);
  await store.save([{ id: 'source-b', checkedAt: now - 500, data: 3 }]);

  assert.deepEqual(await store.load(), [{ id: 'source-b', checkedAt: now - 500, data: 3 }]);
  assert.equal(await readFile(unrelatedTxt, 'utf8'), 'keep me\n');
  assert.equal(await readFile(unrelatedJson, 'utf8'), '{"keep":true}\n');
  assert.equal((await lstat(unrelatedSubdir)).isDirectory(), true);

  const entriesAfterReplace = (await readdir(dir)).sort();
  assert.deepEqual(entriesAfterReplace, ['extra-dir', 'notes.txt', 'other.json', 'snapshot-source-b.json']);

  await store.save([]);
  assert.deepEqual(await store.load(), []);
  assert.deepEqual((await readdir(dir)).sort(), ['extra-dir', 'notes.txt', 'other.json']);
});

test('load skips expired and future timestamps while keeping entries at exact maxAge boundary', async (t) => {
  const dir = await makeTempDir(t);
  const now = 1_700_000_100_000;
  const store = new SnapshotStore({ directory: dir, maxAgeSeconds: 60 }, FP_A, {
    now: () => now,
  });

  await store.save([
    { id: 'fresh', checkedAt: now - 10_000 },
    { id: 'boundary', checkedAt: now - 60_000 },
    { id: 'expired', checkedAt: now - 60_001 },
    { id: 'future', checkedAt: now + 1 },
  ]);

  const loaded = await store.load();
  assert.deepEqual(
    loaded.map(s => s.id),
    ['boundary', 'fresh'],
  );
});

test('load skips corrupted, mismatched, incompatible, and invalid snapshot files', async (t) => {
  const dir = await makeTempDir(t);
  const now = 1_700_000_000_000;
  const store = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });

  await store.save([{ id: 'valid-source', checkedAt: now - 1000, ok: true }]);

  // Matching files cannot be restored under another configuration.
  const otherStore = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_B, {
    now: () => now,
  });
  const tampered = JSON.parse(await readFile(join(dir, 'snapshot-valid-source.json'), 'utf8'));
  tampered.snapshot.id = 'wrong-fp';
  await writeFile(join(dir, 'snapshot-wrong-fp.json'), JSON.stringify(tampered));
  // Wrong version
  await writeFile(
    join(dir, 'snapshot-wrong-ver.json'),
    JSON.stringify({
      version: 2,
      tag: tampered.tag,
      snapshot: { id: 'wrong-ver', checkedAt: now - 500 },
    }),
  );
  // Filename id != snapshot.id
  await writeFile(
    join(dir, 'snapshot-mismatch.json'),
    JSON.stringify({
      version: 1,
      tag: tampered.tag,
      snapshot: { id: 'other-id', checkedAt: now - 500 },
    }),
  );
  // Corrupted JSON and invalid UTF-8
  await writeFile(join(dir, 'snapshot-bad-json.json'), '{not-json');
  await writeFile(join(dir, 'snapshot-bad-utf8.json'), Buffer.from([0xff, 0xfe, 0x00]));
  // Invalid checkedAt
  await writeFile(
    join(dir, 'snapshot-bad-time.json'),
    JSON.stringify({
      version: 1,
      tag: tampered.tag,
      snapshot: { id: 'bad-time', checkedAt: '2026-01-01' },
    }),
  );

  assert.deepEqual(await store.load(), [{ id: 'valid-source', checkedAt: now - 1000, ok: true }]);
  assert.deepEqual(await otherStore.load(), []);
});

test('prevents traversal, rejects invalid save payloads, ignores symlinks, and enforces bounded reads', async (t) => {
  const root = await makeTempDir(t);
  const cacheDir = join(root, 'cache');
  const outsideFile = join(root, 'secret.json');
  const now = 1_700_000_000_000;
  const store = new SnapshotStore({ directory: cacheDir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });

  await writeFile(
    outsideFile,
    JSON.stringify({
      version: 1,
      fingerprint: FP_A,
      snapshot: { id: 'escape', checkedAt: now - 100 },
    }),
  );

  await assert.rejects(() => store.save('not-an-array'));
  await assert.rejects(() => store.save([null]));
  await assert.rejects(() => store.save([{ id: '../escape', checkedAt: now }]));
  await assert.rejects(() => store.save([{ id: 'Upper', checkedAt: now }]));
  await assert.rejects(() => store.save([{ id: 'a'.repeat(65), checkedAt: now }]));
  await assert.rejects(() => store.save([{ id: 'dup', checkedAt: now }, { id: 'dup', checkedAt: now }]));
  await assert.rejects(() => store.save([{ id: 'bad-ts', checkedAt: -1 }]));
  await assert.rejects(() =>
    store.save(Array.from({ length: 257 }, (_, i) => ({ id: `s-${i}`, checkedAt: now }))),
  );

  await store.save([{ id: 'good', checkedAt: now - 100 }]);
  await symlink(outsideFile, join(cacheDir, 'snapshot-escape.json'));

  // Symlinked file inside cache directory must never be followed.
  assert.deepEqual(await store.load(), [{ id: 'good', checkedAt: now - 100 }]);

  // Oversized file (> 160 MiB) must be skipped safely.
  const hugePath = join(cacheDir, 'snapshot-huge.json');
  const fh = await open(hugePath, 'w');
  try {
    await fh.truncate(160 * 1024 * 1024 + 1);
  } finally {
    await fh.close();
  }
  assert.deepEqual(await store.load(), [{ id: 'good', checkedAt: now - 100 }]);

  // Symlinked target is atomically replaced with a real owner-only file on save.
  await store.save([{ id: 'escape', checkedAt: now - 50 }]);
  const escapeStat = await lstat(join(cacheDir, 'snapshot-escape.json'));
  assert.equal(escapeStat.isSymbolicLink(), false);
  assert.equal(escapeStat.isFile(), true);
  assert.equal(escapeStat.mode & 0o777, 0o600);
});

test('load returns [] when more than 256 managed snapshot files exist', async (t) => {
  const dir = await makeTempDir(t);
  const now = 1_700_000_000_000;
  const store = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });

  const maxSet = Array.from({ length: 256 }, (_, i) => ({ id: `src-${i}`, checkedAt: now - 100 }));
  await store.save(maxSet);
  assert.equal((await store.load()).length, 256);

  await writeFile(
    join(dir, 'snapshot-src-256.json'),
    JSON.stringify({
      version: 1,
      fingerprint: FP_A,
      snapshot: { id: 'src-256', checkedAt: now - 100 },
    }),
  );
  assert.deepEqual(await store.load(), []);
});

test('skips re-writing unchanged snapshot files across same and fresh instances', async (t) => {
  const dir = await makeTempDir(t);
  const now = 1_700_000_000_000;
  const store1 = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });

  const snapA = { id: 'alpha', checkedAt: now - 1000, commit: '111' };
  const snapB = { id: 'beta', checkedAt: now - 2000, commit: '222' };
  await store1.save([snapA, snapB]);

  const pathA = join(dir, 'snapshot-alpha.json');
  const pathB = join(dir, 'snapshot-beta.json');
  const statA1 = await lstat(pathA, { bigint: true });
  const statB1 = await lstat(pathB, { bigint: true });

  // Same instance, identical data: neither inode nor mtimeNs changes.
  await store1.save([structuredClone(snapA), structuredClone(snapB)]);
  const statA2 = await lstat(pathA, { bigint: true });
  const statB2 = await lstat(pathB, { bigint: true });
  assert.equal(statA2.ino, statA1.ino);
  assert.equal(statA2.mtimeNs, statA1.mtimeNs);
  assert.equal(statB2.ino, statB1.ino);
  assert.equal(statB2.mtimeNs, statB1.mtimeNs);

  // Fresh instance, one unchanged and one updated timestamp: only changed file is rewritten.
  const store2 = new SnapshotStore({ directory: dir, maxAgeSeconds: 3600 }, FP_A, {
    now: () => now,
  });
  await store2.save([snapA, { id: 'beta', checkedAt: now - 500, commit: '222' }]);
  const statA3 = await lstat(pathA, { bigint: true });
  const statB3 = await lstat(pathB, { bigint: true });
  assert.equal(statA3.ino, statA1.ino);
  assert.equal(statA3.mtimeNs, statA1.mtimeNs);
  assert.notEqual(statB3.ino, statB1.ino);
});

test('real IO errors and symlinked cache directories throw so callers can warn', async (t) => {
  const root = await makeTempDir(t);
  const fileAsDir = join(root, 'not-a-dir');
  await writeFile(fileAsDir, 'file');

  const storeFileDir = new SnapshotStore({ directory: fileAsDir }, FP_A);
  await assert.rejects(() => storeFileDir.load());
  await assert.rejects(() => storeFileDir.save([]));

  const realDir = join(root, 'real');
  const linkDir = join(root, 'link');
  await mkdir(realDir);
  await symlink(realDir, linkDir);

  const storeLinkDir = new SnapshotStore({ directory: linkDir }, FP_A);
  await assert.rejects(() => storeLinkDir.load());
  await assert.rejects(() => storeLinkDir.save([]));

  // Unreadable directory fails on load (when not running as root).
  if (process.getuid?.() !== 0) {
    const lockedDir = join(root, 'locked');
    await mkdir(lockedDir, { mode: 0o000 });
    t.after(() => chmod(lockedDir, 0o700).catch(() => {}));
    const storeLocked = new SnapshotStore({ directory: lockedDir }, FP_A);
    await assert.rejects(() => storeLocked.load());
  }
});

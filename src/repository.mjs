import { createHash } from "node:crypto";
import { parseDocument } from "yaml";

// Catalog operations read Git objects; no repository is cloned, checked out or run.
export const MAX = Object.freeze({
  roots: 32,
  tree: 8 * 1024 * 1024,
  entries: 60000,
  skills: 5000,
  manifest: 96 * 1024,
  frontmatter: 16 * 1024,
  totalManifests: 96 * 1024 * 1024,
  assets: 256,
  asset: 128 * 1024,
  blobCache: 16 * 1024 * 1024,
  concurrency: 6,
});
export const slug = (s) =>
  typeof s === "string" &&
  s.length <= 64 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);
const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
export const normalPath = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.length <= 512 &&
  !/[\\\u0000-\u001f\u007f:#?%]/.test(s) &&
  s.split("/").every((x) => x && x !== "." && x !== "..");
export const supportedAsset = (p) =>
  normalPath(p) &&
  p !== "SKILL.md" && !p.endsWith("/SKILL.md") &&
  !p.split("/").some((s) => s.startsWith(".")) &&
  /\.(?:md|mdx|txt|rst|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|sql|py|js|jsx|mjs|cjs|ts|tsx|sh|bash|zsh|fish|ps1|rb|go|rs|java|kt|kts|lua|r|pl|php|c|cc|cpp|h|hpp|css|svg|jinja2?|j2|tmpl)$/i.test(
    p,
  );
const inRoot = (p, roots) =>
  roots.some((x) => x === "" || p === x || p.startsWith(`${x}/`));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function error(s) {
  throw new Error(s);
}
const immutableEntry = (x) =>
  x?.type === "blob" &&
  (x.mode === "100644" || x.mode === "100755") &&
  sha(x.sha) &&
  Number.isSafeInteger(x.size) &&
  x.size >= 0 &&
  normalPath(x.path);
async function pool(items, fn) {
  let i = 0,
    failure;
  const res = new Array(items.length);
  await Promise.all(
    Array.from(
      { length: Math.min(MAX.concurrency, items.length) },
      async () => {
        while (i < items.length && !failure) {
          const ix = i++;
          try {
            res[ix] = await fn(items[ix]);
          } catch (e) {
            failure = e;
          }
        }
      },
    ),
  );
  if (failure) throw failure;
  return res;
}
function readMetadata(text, dir) {
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
  if (
    !match ||
    match.index !== 0 ||
    Buffer.byteLength(match[1]) > MAX.frontmatter
  )
    error("Invalid or oversized SKILL.md frontmatter.");
  const doc = parseDocument(match[1], {
    schema: "core",
    strict: true,
    uniqueKeys: true,
    prettyErrors: false,
  });
  if (doc.errors.length || doc.warnings.length)
    error("Invalid or unsupported YAML frontmatter.");
  let v;
  try {
    v = doc.toJS({ maxAliasCount: 0 });
  } catch {
    error("Unsupported YAML frontmatter structure.");
  }
  if (!slug(v?.name) || (dir && dir.split("/").at(-1) !== v.name))
    error("Skill name must be a lowercase slug matching its directory.");
  if (
    typeof v.description !== "string" ||
    !v.description.trim() ||
    v.description.length > 1024 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v.description)
  )
    error("Missing or invalid skill description.");
  const raw = v.metadata?.tags ?? v.tags;
  const tags = (
    Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : []
  )
    .filter((t) => typeof t === "string")
    .map((t) => t.trim())
    .filter((t) => t.length && t.length <= 64 && !/[\x00-\x1f\x7f]/.test(t))
    .slice(0, 16);
  return {
    name: v.name,
    description: v.description.trim(),
    ...(tags.length ? { tags: [...new Set(tags)] } : {}),
  };
}
class BlobCache {
  #values = new Map();
  #bytes = 0;
  get(key) {
    const e = this.#values.get(key);
    if (e) {
      this.#values.delete(key);
      this.#values.set(key, e);
    }
    return e;
  }
  set(key, text, size) {
    if (this.#values.has(key)) return;
    this.#values.set(key, { text, size });
    this.#bytes += size;
    while (this.#bytes > MAX.blobCache || this.#values.size > 2048) {
      const k = this.#values.keys().next().value;
      this.#bytes -= this.#values.get(k).size;
      this.#values.delete(k);
    }
  }
}
class InvalidText extends Error {}

export class RepositoryIndex {
  #github;
  #cache = new BlobCache();

  constructor(github) {
    this.#github = github;
  }
  async #api(repo, route, limit) {
    return (await this.#github.request(`/repos/${repo}/${route}`, limit)).body;
  }
  async blob(repo, b, max) {
    if (b.size > max) error("File exceeds the read limit.");
    const key = `${repo}/${b.sha}`,
      cached = this.#cache.get(key);
    if (cached && cached.size === b.size) return cached.text;
    const data = await this.#api(repo, `git/blobs/${b.sha}`, 2 * max + 8192);
    if (
      data?.encoding !== "base64" ||
      data.sha !== b.sha ||
      data.size !== b.size ||
      typeof data.content !== "string"
    )
      error("Invalid Git blob.");
    const base64 = data.content.replace(/[\r\n]/g, "");
    if (
      base64.length !== Math.ceil(b.size / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
    )
      error("Invalid Git blob encoding.");
    const bytes = Buffer.from(base64, "base64");
    if (
      bytes.length !== b.size ||
      createHash("sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex") !== b.sha
    )
      error("Git blob integrity mismatch.");
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new InvalidText("Binary or invalid UTF-8 file.");
    }
    if (text.includes("\0")) throw new InvalidText("Binary or invalid UTF-8 file.");
    this.#cache.set(key, text, b.size);
    return text;
  }
  async prepare(source, previous) {
    const { id, repo, ref, roots, auto = false } = source;
    const c = await this.#api(repo, `commits/${encodeURIComponent(ref)}`, 2 * 1024 * 1024);
    const commit = c?.sha, tree = c?.commit?.tree?.sha;
    if (!sha(commit) || !sha(tree) || (sha(ref.toLowerCase()) && commit !== ref.toLowerCase()))
      error("Invalid commit.");
    const checkedAt = Date.now();
    if (previous?.commit === commit && previous.tree !== tree) error("Inconsistent commit tree.");
    if (previous?.tree === tree) {
      // Record provenance is attached at publication, including for empty commits.
      return { count: previous.records.length, bytes: previous.bytes, load: async () => ({ ...previous, commit, checkedAt }) };
    }

    const data = await this.#api(repo, `git/trees/${tree}?recursive=1`, MAX.tree);
    if (data?.truncated !== false || !Array.isArray(data.tree) ||
        data.tree.length > MAX.entries || (data.sha !== undefined && data.sha !== tree))
      error("Incomplete or inconsistent Git tree.");
    const files = data.tree.filter(f => immutableEntry(f) && inRoot(f.path, roots));
    const manifests = files.filter(isManifest)
      .sort((a, b) => cmp(a.path, b.path));
    if (manifests.length > MAX.skills) error("Too many manifests.");
    const byDir = new Map();
    let bytes = 0;
    const skips = { empty: 0, oversized: 0, invalid: 0, duplicate: 0 };
    // Even a malformed or symlinked manifest separates a child from its parent.
    const boundaries = new Set(data.tree
      .filter(f => f?.type === "blob" && typeof f.path === "string" && isManifest(f))
      .map(directory));
    for (const manifest of manifests) {
      const dir = directory(manifest);
      if (byDir.has(dir)) error("Duplicate skill path.");
      if (!manifest.size || manifest.size > MAX.manifest) {
        if (manifest.size) skips.oversized++;
        else skips.empty++;
        continue;
      }
      bytes += manifest.size;
      if (bytes > MAX.totalManifests) error("Manifest budget exceeded.");
      byDir.set(dir, { manifest: descriptor(manifest), assets: [] });
    }
    // Assign assets before filtering so nested or disabled skills never leak files to a parent.
    for (const file of files) {
      if (isManifest(file) || file.size > MAX.asset) continue;
      let cut = file.path.lastIndexOf("/");
      for (;;) {
        const dir = cut === -1 ? "" : file.path.slice(0, cut);
        if (boundaries.has(dir)) {
          const node = byDir.get(dir);
          if (node && node.assets.length < MAX.assets && supportedAsset(relativePath(dir, file.path)))
            node.assets.push(descriptor(file));
          break;
        }
        if (cut <= 0) break;
        cut = file.path.lastIndexOf("/", cut - 1);
      }
    }
    const snapshot = { id, repo, auto, checkedAt, commit, tree, skips };
    return { count: byDir.size, bytes, load: () => this.#index(snapshot, byDir, previous) };
  }

  async #index(snapshot, byDir, previous) {
    const { repo, skips } = snapshot;
    const bodies = new Map(previous?.records.map(r => [r.manifest.sha, r.body]));
    const priorPaths = new Map(previous?.records.map(r => [r.meta.name, r.manifest.path]));
    const selected = new Map();
    const indexed = await pool([...byDir], async ([dir, { manifest, assets }]) => {
      let body;
      try {
        body = bodies.get(manifest.sha) ?? await this.blob(repo, manifest, MAX.manifest);
      } catch (err) {
        if (err instanceof InvalidText) return null;
        throw err;
      }
      if (Buffer.byteLength(body) !== manifest.size) error("Invalid manifest size.");
      try {
        return { manifest, body, assets, meta: readMetadata(body, dir) };
      } catch {
        return null;
      }
    });
    // Resolve duplicate names in path order. Keep an existing valid definition
    // when a newly added path would otherwise take over its published ID.
    for (const record of indexed) {
      if (!record) { skips.invalid++; continue; }
      const name = record.meta.name;
      if (selected.has(name)) skips.duplicate++;
      if (!selected.has(name) || priorPaths.get(name) === record.manifest.path) selected.set(name, record);
    }
    const records = [...selected.values()];
    const skippedManifests = Object.values(skips).reduce((sum, n) => sum + n, 0);
    if (skippedManifests && !records.length && previous?.records.length)
      throw Object.assign(new Error("All previously indexed skills are malformed."), {
        code: "no_valid_manifests", skips, skippedManifests,
      });
    return { ...snapshot, records, skippedManifests, bytes: records.reduce((n, r) => n + r.manifest.size, 0) };
  }
}

const descriptor = ({ path, sha, size }) => ({ path, sha, size });
const isManifest = f => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md");
export const directory = f => f.path === "SKILL.md" ? "" : f.path.slice(0, -9);
export const relativePath = (dir, path) => dir ? path.slice(dir.length + 1) : path;

// Cache files are data. Recheck source boundaries, Git blob identities and metadata
// before allowing a disk record to drive a public read or authenticated blob request.
export function restoreSnapshot(snapshot, source) {
  const { id, repo, auto, commit, tree, records, checkedAt, skippedManifests } = snapshot;
  const { empty, oversized, invalid, duplicate } = snapshot.skips ?? {};
  const skips = { empty, oversized, invalid, duplicate };
  if (id !== source.id || repo !== source.repo || auto !== Boolean(source.auto) ||
      !sha(commit) || !sha(tree) || (sha(source.ref.toLowerCase()) && commit !== source.ref.toLowerCase()) ||
      !Array.isArray(records) || records.length > MAX.skills ||
      !Object.values(skips).every(n => Number.isSafeInteger(n) && n >= 0) ||
      skippedManifests !== empty + oversized + invalid + duplicate || skippedManifests > MAX.skills)
    error("Invalid cached source.");
  const valid = (f, limit) => normalPath(f?.path) && inRoot(f.path, source.roots) &&
    sha(f.sha) && Number.isInteger(f.size) && f.size >= 0 && f.size <= limit;
  let bytes = 0;
  const names = new Set();
  for (const record of records) {
    const { manifest, body, assets } = record;
    if (!valid(manifest, MAX.manifest) || !isManifest(manifest) ||
        typeof body !== "string" || Buffer.byteLength(body) !== manifest.size ||
        createHash("sha1").update(`blob ${manifest.size}\0`).update(body).digest("hex") !== manifest.sha ||
        !Array.isArray(assets) || assets.length > MAX.assets) error("Invalid cached manifest.");
    bytes += manifest.size;
    const dir = directory(manifest);
    record.meta = readMetadata(body, dir);
    if (names.has(record.meta.name)) error("Duplicate cached skill.");
    names.add(record.meta.name);
    for (const file of assets) {
      if (!valid(file, MAX.asset) || !inRoot(file.path, [dir]) ||
          !supportedAsset(relativePath(dir, file.path))) error("Invalid cached asset.");
    }
  }
  return { id, repo, auto, checkedAt, commit, tree, records, skips, skippedManifests, bytes };
}

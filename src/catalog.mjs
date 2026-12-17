import { createHash, createHmac, randomBytes } from "node:crypto";
import { parseDocument } from "yaml";
import { autoSource, dedicatedManifests, repoName, starredCandidates, starredSettings } from "./starred.mjs";

// Catalog operations read Git objects; no repository is cloned, checked out or run.
const MAX = Object.freeze({
  sources: 32,
  roots: 32,
  tree: 8 * 1024 * 1024,
  entries: 60000,
  skills: 1000,
  manifest: 96 * 1024,
  frontmatter: 16 * 1024,
  totalManifests: 24 * 1024 * 1024,
  assets: 256,
  asset: 128 * 1024,
  blobCache: 16 * 1024 * 1024,
  concurrency: 6,
});
const slug = (s) =>
  typeof s === "string" &&
  s.length <= 64 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);
const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const normalPath = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.length <= 512 &&
  !/[\\\u0000-\u001f\u007f:#?%]/.test(s) &&
  s.split("/").every((x) => x && x !== "." && x !== "..");
const supportedAsset = (p) =>
  normalPath(p) &&
  /^(references|scripts|assets)\//.test(p) &&
  !p.split("/").some((s) => s.startsWith(".")) &&
  /\.(?:md|mdx|txt|rst|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|sql|py|js|jsx|mjs|cjs|ts|tsx|sh|bash|zsh|fish|ps1|rb|go|rs|java|kt|kts|lua|r|pl|php|c|cc|cpp|h|hpp|css|svg|jinja2?|j2|tmpl)$/i.test(
    p,
  );
const inRoot = (p, roots) =>
  roots.some((x) => x === "" || p === x || p.startsWith(`${x}/`));
const digest = (...chunks) => {
  const h = createHash("sha256");
  for (const c of chunks) h.update(c);
  return h.digest("hex");
};
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function error(s) {
  throw new Error(s);
}
function settings(config, starred) {
  const sources = config?.sources ?? [];
  if (!Array.isArray(sources) || sources.length > MAX.sources ||
      (!sources.length && !starred) || (sources.length === MAX.sources && starred))
    error("Configure sources, a starred user, or both within the 32-source limit.");
  const ids = new Set();
  return sources.map((s) => {
    if (!slug(s?.id) || ids.has(s.id)) error("Invalid or duplicate source id.");
    ids.add(s.id);
    if (!repoName(s.repo)) error("Expected GitHub repository owner/name.");
    const ref = s.ref ?? "HEAD";
    if (
      typeof ref !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(ref) ||
      !normalPath(ref) ||
      ref.includes("..")
    )
      error("Invalid Git ref.");
    const roots = s.paths ?? ["."];
    if (
      !Array.isArray(roots) ||
      !roots.length ||
      roots.length > MAX.roots ||
      !roots.every((p) => p === "." || normalPath(p))
    )
      error('Invalid source paths. Use "." for the repository root.');
    return {
      id: s.id,
      repo: s.repo,
      ref,
      roots: [...new Set(roots.map((p) => (p === "." ? "" : p)))],
    };
  });
}
async function boundedJson(response, limit) {
  if (!response.body?.getReader) error("Missing GitHub response body.");
  const reader = response.body.getReader();
  let n = 0;
  const pieces = [];
  try {
    if (Number(response.headers?.get("content-length")) > limit)
      error("GitHub response exceeds size limit.");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > limit) error("GitHub response exceeds size limit.");
      pieces.push(value);
    }
    return JSON.parse(Buffer.concat(pieces, n).toString("utf8"));
  } catch (e) {
    try {
      await reader.cancel();
    } catch {}
    throw e;
  } finally {
    reader.releaseLock();
  }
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
/** In-memory, commit-pinned registry. Explicit and opt-in public starred sources. */
export class Catalog {
  #sources;
  #starred;
  #fetch;
  #token;
  #cache = new BlobCache();
  #records = new Map();
  #version = "";
  #refreshing;
  #cursorKey = randomBytes(32);
  constructor(
    config,
    { fetchImpl = globalThis.fetch, token = process.env.GITHUB_TOKEN } = {},
  ) {
    this.#starred = starredSettings(config?.starred);
    this.#sources = settings(config, this.#starred);
    if (typeof fetchImpl !== "function")
      error("Fetch implementation required.");
    this.#fetch = fetchImpl;
    this.#token = token;
  }
  async #api(repo, route, limit, publicOnly = false) {
    return (await this.#request(`/repos/${repo}/${route}`, limit, publicOnly)).body;
  }
  async #request(path, limit, publicOnly) {
    let res;
    try {
      res = await this.#fetch(`https://api.github.com${path}`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "github-skills-mcp",
          ...(!publicOnly && this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
        },
      });
    } catch {
      error("GitHub request failed or timed out.");
    }
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {}
      throw Object.assign(new Error(
        `GitHub request failed (HTTP ${res.status}). Check repo access, ref, or API rate limit.`,
      ), { status: res.status });
    }
    try {
      const hasNext = /;\s*rel="next"(?:\s*[,;]|\s*$)/i.test(res.headers?.get("link") ?? "");
      return { body: await boundedJson(res, limit), hasNext };
    } catch {
      error("Invalid, timed-out or oversized GitHub response.");
    }
  }
  async #blob(repo, b, max, publicOnly = false) {
    if (b.size > max) error("File exceeds the read limit.");
    const key = `${publicOnly ? "public" : "configured"}/${repo}/${b.sha}`,
      cached = this.#cache.get(key);
    if (cached && cached.size === b.size) return cached.text;
    const data = await this.#api(repo, `git/blobs/${b.sha}`, 2 * max + 8192, publicOnly);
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
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      error("Binary or invalid UTF-8 file.");
    }
    if (text.includes("\0")) error("Binary or invalid UTF-8 file.");
    this.#cache.set(key, text, b.size);
    return text;
  }
  async #build() {
    const next = new Map(),
      commits = [];
    let totalBytes = 0;
    const ids = new Set(this.#sources.map(source => source.id));
    let candidates = [], starred;
    if (this.#starred) {
      const { candidates: repos, listed, pageLimitReached } = await starredCandidates(
        this.#starred, this.#sources, path => this.#request(path, 2 * 1024 * 1024, true),
      );
      candidates = repos;
      starred = {
        listed, candidates: candidates.length, inspected: 0, repositories: [],
        skippedManifests: 0, pageLimitReached, inspectionLimitReached: false,
      };
    }
    const maxStarRepos = Math.min(this.#starred?.maxRepos ?? 0, MAX.sources - this.#sources.length);
    const maxInspected = maxStarRepos * 3;
    for (const source of [...this.#sources, ...candidates]) {
      const auto = typeof source === "string";
      if (auto && (starred.repositories.length >= maxStarRepos || starred.inspected >= maxInspected)) {
        starred.inspectionLimitReached = true;
        break;
      }
      const s = auto ? autoSource(source, ids) : source;
      if (auto) { starred.inspected++; ids.add(s.id); }
      let c, tree;
      try {
        c = await this.#api(
          s.repo, `commits/${encodeURIComponent(s.ref)}`, 2 * 1024 * 1024, auto,
        );
        if (!sha(c?.sha) || !sha(c.commit?.tree?.sha))
          error(`Invalid commit in ${s.id}.`);
        if (sha(s.ref.toLowerCase()) && c.sha !== s.ref.toLowerCase())
          error(`Configured commit mismatch in ${s.id}.`);
        tree = await this.#api(
          s.repo, `git/trees/${c.commit.tree.sha}?recursive=1`, MAX.tree, auto,
        );
      } catch (e) {
        // Public repos can disappear or become private between listing and read.
        if (auto && (e.status === 404 || e.status === 409)) continue;
        throw e;
      }
      const commit = c.sha;
      if (
        tree?.truncated !== false ||
        !Array.isArray(tree.tree) ||
        tree.tree.length > MAX.entries
      ) {
        if (auto && tree?.truncated === true) continue;
        error(`Incomplete or oversized Git tree in ${s.id}; configure a smaller source repository.`);
      }
      const files = tree.tree.filter(
        (x) => immutableEntry(x) && inRoot(x.path, s.roots),
      );
      const manifests = (auto
        ? dedicatedManifests(tree.tree, files)
        : files.filter(f => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md")))
        .sort((a, b) => cmp(a.path, b.path));
      if (auto && !manifests.length) continue;
      if (next.size + manifests.length > MAX.skills)
        error("Too many skills in configured sources.");
      const byDir = new Map();
      for (const m of manifests) {
        if (m.size > MAX.manifest && auto) { starred.skippedManifests++; continue; }
        totalBytes += m.size;
        if (m.size > MAX.manifest || totalBytes > MAX.totalManifests)
          error("Manifest byte budget exceeded.");
        const dir = m.path === "SKILL.md" ? "" : m.path.slice(0, -9);
        if (byDir.has(dir)) error("Duplicate skill path.");
        byDir.set(dir, { m, assets: new Map() });
      }
      // Associate with the nearest skill; nested skills never leak files into a parent.
      for (const f of files) {
        if (f.path === "SKILL.md" || f.path.endsWith("/SKILL.md")) continue;
        let cut = f.path.lastIndexOf("/");
        for (;;) {
          const dir = cut === -1 ? "" : f.path.slice(0, cut),
            node = byDir.get(dir);
          if (node) {
            const rel = dir ? f.path.slice(dir.length + 1) : f.path;
            if (f.size <= MAX.asset && supportedAsset(rel)) {
              if (node.assets.size >= MAX.assets) {
                if (!auto) error("Too many assets in one skill.");
              } else node.assets.set(rel, f);
            }
            break;
          }
          if (cut <= 0) break;
          cut = f.path.lastIndexOf("/", cut - 1);
        }
      }
      const before = next.size;
      for (const record of await pool(
        [...byDir],
        async ([dir, { m, assets }]) => {
          const body = await this.#blob(s.repo, m, MAX.manifest, auto);
          let meta;
          try {
            meta = readMetadata(body, dir);
          } catch (e) {
            if (auto) { starred.skippedManifests++; return null; }
            throw new Error(`${s.id}:${m.path}: ${e.message}`);
          }
          const source = { repo: s.repo, commit, path: m.path };
          return {
            meta: { id: `${s.id}/${meta.name}`, ...meta, source },
            body,
            assets,
            publicOnly: auto,
          };
        },
      )) {
        if (!record) continue;
        if (next.has(record.meta.id)) {
          if (auto) { starred.skippedManifests++; continue; }
          error(`Duplicate skill id in ${s.id}; choose narrower paths or separate source ids.`);
        }
        next.set(record.meta.id, record);
      }
      if (!auto || next.size > before) commits.push(`${s.id}:${commit}`);
      if (auto && next.size > before) starred.repositories.push(s.repo);
    }
    this.#records = next;
    this.#version = digest(...commits.map(commit => `${commit}\n`));
    return { skills: next.size, sources: commits.length, ...(starred ? { starred } : {}) };
  }
  refresh() {
    if (!this.#refreshing)
      this.#refreshing = this.#build().finally(() => {
        this.#refreshing = undefined;
      });
    return this.#refreshing;
  }
  #sig(q, offset) {
    return createHmac("sha256", this.#cursorKey)
      .update(JSON.stringify([this.#version, q, offset]))
      .digest("base64url");
  }
  search({ query = "", limit = 10, cursor } = {}) {
    if (
      typeof query !== "string" ||
      query.length > 256 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    )
      error("Invalid search query or page size.");
    const q = query.trim().toLowerCase(),
      tokens = q.split(/\s+/).filter(Boolean);
    let offset = 0;
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || cursor.length > 512)
        error("Invalid cursor.");
      const parts = /^([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{43})$/.exec(cursor);
      if (!parts || this.#sig(q, +parts[1]) !== parts[2])
        error("Invalid or stale cursor. Restart search.");
      offset = +parts[1];
    }
    const hits = [];
    for (const { meta } of this.#records.values()) {
      const name = meta.name.toLowerCase(),
        tags = (meta.tags ?? []).join(" ").toLowerCase(),
        desc = meta.description.toLowerCase(),
        id = meta.id;
      let score = 0,
        ok = true;
      for (const t of tokens) {
        const v =
          (name === t ? 12 : 0) +
          (name.includes(t) ? 6 : 0) +
          (tags.includes(t) ? 4 : 0) +
          (id.includes(t) ? 2 : 0) +
          (desc.includes(t) ? 1 : 0);
        if (!v) {
          ok = false;
          break;
        }
        score += v;
      }
      if (ok) hits.push({ score, meta });
    }
    hits.sort((a, b) => b.score - a.score || cmp(a.meta.id, b.meta.id));
    const end = offset + limit;
    return {
      items: hits.slice(offset, end).map((r) => structuredClone(r.meta)),
      ...(end < hits.length
        ? { nextCursor: `${end}.${this.#sig(q, end)}` }
        : {}),
    };
  }
  #record(id) {
    const r = this.#records.get(id);
    if (!r) error("Unknown skill id. Use search_skills.");
    return r;
  }
  get(id) {
    const r = this.#record(id);
    return {
      ...structuredClone(r.meta),
      assets: [...r.assets]
        .sort(([a], [b]) => cmp(a, b))
        .map(([path, f]) => ({ path, size: f.size })),
    };
  }
  async read(id, path) {
    const r = this.#record(id);
    if (path === "SKILL.md")
      return { text: r.body, path, source: { ...r.meta.source } };
    if (!supportedAsset(path) || !r.assets.has(path))
      error("Unknown or unsupported skill asset. Use the asset manifest.");
    const f = r.assets.get(path);
    return {
      text: await this.#blob(r.meta.source.repo, f, MAX.asset, r.publicOnly),
      path,
      source: { ...r.meta.source, path: f.path },
    };
  }
}

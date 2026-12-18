import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { autoSource, MAX_SOURCES, planInspections, repoName, starredCandidates, starredSettings } from "./starred.mjs";
import { GitHubClient } from "./github.mjs";
import { cacheSettings, SnapshotStore } from "./cache.mjs";
import { MAX, directory, relativePath, normalPath, RepositoryIndex, restoreSnapshot, slug, supportedAsset } from "./repository.mjs";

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
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES ||
      (!sources.length && !starred) || (sources.length === MAX_SOURCES && starred))
    error("Configure sources, a starred user, or both within the 256-source limit.");
  const ids = new Set();
  return sources.map((s) => {
    if (!slug(s?.id) || ids.has(s.id)) error("Invalid or duplicate source id.");
    if (Object.keys(s).some(key => !["id", "repo", "ref", "paths"].includes(key)))
      error("Unknown source setting. Use id, repo, ref and paths.");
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
    const roots = s.paths === undefined ? ["."] : s.paths;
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

function disabledSettings(value = []) {
  if (!Array.isArray(value) || value.length > MAX.skills)
    error("Expected disabledSkills to be an array of up to 5000 selectors.");
  const selectors = new Map();
  for (const rule of value) {
    const parts = typeof rule === "string" ? rule.split("/") : [];
    const name = parts.pop();
    if (!slug(name) || (parts.length === 1 && !slug(parts[0])) ||
        (parts.length === 2 && !repoName(parts.join("/"))) || parts.length > 2)
      error("Expected disabledSkills entries of the form skill, source/skill or owner/repo/skill.");
    selectors.set(rule.toLowerCase(), rule);
  }
  return selectors;
}

function failure(repo, err, stale) {
  const reason = err.retryAt ? "rate_limited" : err.status ? "http_" + err.status :
    err.code ?? "invalid_or_unavailable";
  return { repo, reason, servingPreviousSnapshot: stale,
    ...(err.retryAt ? { retryAt: err.retryAt } : {}) };
}

function accessDenied(err) {
  return err.code === "not_public" || (!err.retryAt &&
    ([401, 404, 410].includes(err.status) || (err.status === 403 && err.accessDenied)));
}

// The assembled catalog is immutable for readers until all source decisions are complete.
export class Catalog {
  #sources;
  #starred;
  #disabled;
  #github;
  #authenticated;
  #index;
  #store;
  #persisted = new Map();
  #pendingStars = new Map();
  #maxCacheAge;
  #snapshots = new Map();
  #starHistory = new Map();
  #records = new Map();
  #disabledCount = 0;
  #unmatched;
  #version = "";
  #refreshing;
  #cursorKey = randomBytes(32);

  constructor(config, { fetchImpl = globalThis.fetch, token = process.env.GITHUB_TOKEN } = {}) {
    if (config && Object.keys(config).some(key => !["sources", "starred", "disabledSkills", "cache"].includes(key)))
      error("Unknown catalog setting.");
    this.#starred = starredSettings(config?.starred);
    this.#sources = settings(config, this.#starred);
    this.#disabled = disabledSettings(config.disabledSkills);
    this.#unmatched = this.#disabled;
    if (this.#starred?.user === "me" && !token) error("starred.user me requires GITHUB_TOKEN.");
    this.#authenticated = Boolean(token);
    this.#github = new GitHubClient({ fetchImpl, token, concurrency: MAX.concurrency });
    this.#index = new RepositoryIndex(this.#github);
    const cache = cacheSettings(config.cache);
    if (cache) {
      // Older indexes omitted nested stars and nonstandard asset paths.
      const fingerprint = digest(JSON.stringify([this.#sources, config.starred, "recursive-v2"]), token || "");
      this.#maxCacheAge = cache.maxAgeSeconds * 1000;
      this.#store = new SnapshotStore({ ...cache, directory: join(cache.directory, "snapshots-v1") }, fingerprint);
    }
  }

  #stats() {
    return { sources: this.#snapshots.size, skills: this.#records.size,
      disabledSkills: this.#disabledCount, unmatchedDisabledSkills: [...this.#unmatched.values()] };
  }

  #publish(snapshots) {
    const records = new Map(), commits = [], unmatched = new Map(this.#disabled);
    let disabledSkills = 0;
    for (const snapshot of snapshots.values()) {
      const { id, repo, commit } = snapshot;
      commits.push(id + ":" + commit);
      for (const record of snapshot.records) {
        const name = record.meta.name, key = id + "/" + name;
        if (this.#disabled.size) {
          let hidden = false;
          for (const rule of [name, key, repo.toLowerCase() + "/" + name]) {
            if (!this.#disabled.has(rule)) continue;
            unmatched.delete(rule);
            hidden = true;
          }
          if (hidden) { disabledSkills++; continue; }
        }
        const source = { repo, commit, path: record.manifest.path };
        const dir = directory(record.manifest);
        const assets = new Map(record.assets.map(f => [relativePath(dir, f.path), f]));
        records.set(key, { meta: { id: key, ...record.meta, source }, assets, body: record.body });
      }
    }
    this.#snapshots = snapshots;
    this.#records = records;
    this.#version = digest(commits.sort().join("\n"));
    this.#disabledCount = disabledSkills;
    this.#unmatched = unmatched;
    return this.#stats();
  }

  // Called once before starting the first background refresh. Never re-read disk over live state.
  async restore() {
    if (!this.#store || this.#refreshing || this.#snapshots.size) return;
    const explicit = new Map(this.#sources.map(s => [s.id, s]));
    const ids = new Set(explicit.keys()), snapshots = new Map();
    let count = 0, bytes = 0, stars = 0;
    for (const saved of await this.#store.load()) {
      try {
        let source = explicit.get(saved.id);
        if (saved.auto) {
          if (!this.#starred || stars >= this.#starred.maxRepos || stars + explicit.size >= MAX_SOURCES ||
              !repoName(saved.repo) || this.#starred.exclude.has(saved.repo.toLowerCase()) ||
              this.#sources.some(s => s.repo.toLowerCase() === saved.repo.toLowerCase())) continue;
          source = autoSource(saved.repo, ids);
        }
        if (!source || snapshots.has(saved.id)) continue;
        const entry = restoreSnapshot(saved, source);
        if (count + entry.records.length > MAX.skills || bytes + entry.bytes > MAX.totalManifests) continue;
        count += entry.records.length;
        bytes += entry.bytes;
        if (saved.auto) { stars++; ids.add(entry.id); }
        snapshots.set(entry.id, entry);
      } catch {
        // One invalid cache record must not prevent recovery of healthy repositories.
      }
    }
    if (this.#refreshing || this.#snapshots.size) return;
    this.#persisted = snapshots;
    const immediate = new Map();
    for (const [id, entry] of snapshots)
      (entry.auto ? this.#pendingStars : immediate).set(id, entry);
    if (immediate.size) return this.#publish(immediate);
  }

  // A disk snapshot proves what was public at the last check. Only a new listing
  // can confirm that an automatic source is still selected for this account.
  async #activateStars(listing, limit, checksById) {
    if (listing.err) return;
    const selected = new Set(listing.queue.slice(0, limit * 3).map(({repo}) => repo.toLowerCase()));
    const entries = [...this.#pendingStars.values()].filter(entry =>
      selected.has(entry.repo.toLowerCase()) && Date.now() - entry.checkedAt <= this.#maxCacheAge);
    const checks = await Promise.allSettled(entries.map(entry => this.#requirePublic(entry.repo)));
    this.#pendingStars.clear();
    const warm = new Map(this.#snapshots);
    let count = 0, bytes = 0, stars = 0;
    for (const entry of warm.values()) {
      count += entry.records.length;
      bytes += entry.bytes;
      if (entry.auto) stars++;
    }
    for (const [index, entry] of entries.entries()) {
      const check = checks[index];
      if (check.status === "rejected") {
        checksById.set(entry.id, { err: check.reason });
        continue;
      }
      if (stars >= limit || count + entry.records.length > MAX.skills || bytes + entry.bytes > MAX.totalManifests) continue;
      checksById.set(entry.id, { commit: entry.commit });
      warm.set(entry.id, entry);
      stars++;
      count += entry.records.length;
      bytes += entry.bytes;
    }
    if (warm.size > this.#snapshots.size) this.#publish(warm);
  }

  get hasSnapshot() { return this.#snapshots.size > 0; }

  async #isPublic(repo) {
    const { body } = await this.#github.request("/repos/" + repo, 256 * 1024);
    if (body?.private === true || ["private", "internal"].includes(body?.visibility)) return false;
    if (body?.private !== false || body.visibility !== "public")
      throw new Error("Missing GitHub repository visibility.");
    return true;
  }

  async #requirePublic(repo) {
    if (this.#authenticated && !await this.#isPublic(repo))
      throw Object.assign(new Error("Starred repository is no longer public."), { code: "not_public" });
  }

  async #load(job, verifiedCommit) {
    const snapshot = await job.load();
    // Authenticated reads can succeed after a public star turns private.
    // Revalidate newly fetched content before it can reach either catalog or disk.
    if (job.source.auto && snapshot.records.length && verifiedCommit !== snapshot.commit)
      await this.#requirePublic(job.source.repo);
    return snapshot;
  }

  async #evict(id, summary) {
    this.#persisted.delete(id);
    if (!this.#store) return;
    try { await this.#store.remove(id); }
    catch { summary.errors.push({ reason: "cache_eviction_failed" }); }
  }

  // Positive visibility evidence revokes only those stars, independently of
  // whether the candidate catalog can be committed. Never infer this from a
  // missing page, an access error, or an ambiguous 403.
  async #withdrawPrivateStars(ids, summary) {
    const retained = new Map(this.#snapshots);
    for (const id of ids) {
      retained.delete(id);
      this.#pendingStars.delete(id);
      await this.#evict(id, summary);
    }
    if (retained.size !== this.#snapshots.size) this.#publish(retained);
  }

  async #persist(snapshots, previous, summary) {
    const candidates = await Promise.all([...snapshots.values()].map(async snapshot => {
      const saved = this.#persisted.get(snapshot.id);
      // A transient source error must never promote an unverified snapshot.
      if (previous.get(snapshot.id) === snapshot) return saved;
      if (!this.#authenticated || snapshot.auto) return snapshot;
      try {
        if (await this.#isPublic(snapshot.repo)) return snapshot;
      } catch (err) {
        summary.errors.push({ repo: snapshot.repo, reason: "cache_visibility_unknown" });
        // Preserve the exact previous record and its age on a transient failure.
        if (!accessDenied(err)) return saved;
      }
      await this.#evict(snapshot.id, summary);
    }));
    const eligible = candidates.filter(Boolean);
    // A new star may have filled the slot of a blocked disk entry.
    let available = Math.min(this.#starred?.maxRepos ?? 0, MAX_SOURCES - this.#sources.length)
      - eligible.filter(s => s.auto).length;
    for (const [id, entry] of this.#pendingStars) {
      if (available > 0) { eligible.push(entry); available--; }
      else this.#pendingStars.delete(id);
    }
    await this.#store.save(eligible);
    this.#persisted = new Map(eligible.map(entry => [entry.id, entry]));
  }

  async #build() {
    // A later page can fail after an earlier one confirmed a visibility change.
    const privateRepos = new Set();
    const previousScans = this.#starHistory;
    const known = new Set([...this.#snapshots.values(), ...this.#pendingStars.values()]
      .filter(entry => entry.auto).map(entry => entry.repo.toLowerCase()));
    const listing = this.#starred && starredCandidates(this.#starred, this.#sources,
      path => this.#github.request(path, 2 * 1024 * 1024), privateRepos)
      .then(result => ({ ...result, ...planInspections(result.candidates, known, previousScans, this.#starred.maxProbes) }))
      .catch(err => ({ err }));
    const limit = Math.min(this.#starred?.maxRepos ?? 0, MAX_SOURCES - this.#sources.length);
    const checksById = new Map();
    const pendingBefore = new Map(this.#pendingStars);
    if (this.#pendingStars.size) await this.#activateStars(await listing, limit, checksById);
    const next = new Map(), ids = new Set(this.#sources.map(s => s.id));
    const revoked = new Set(), privateStars = new Set();
    const summary = { updated: 0, unchanged: 0, stale: 0, failed: 0, skippedManifests: 0, manifestWarnings: [], errors: [] };
    let count = 0, bytes = 0;
    // Each previous snapshot owns its space until it is replaced or removed.
    // A growing source cannot evict another source's fallback, even across batches.
    for (const old of this.#snapshots.values()) {
      count += old.records.length;
      bytes += old.bytes;
    }
    const fits = (skills, size) => count + skills <= MAX.skills && bytes + size <= MAX.totalManifests;
    const accept = (source, result) => {
      const previous = this.#snapshots.get(source.id);
      if (previous) {
        count -= previous.records.length;
        bytes -= previous.bytes;
      }
      let { entry, err } = result;
      const skipped = err?.skippedManifests ?? entry?.skippedManifests ?? 0;
      if (skipped) {
        summary.skippedManifests += skipped;
        summary.manifestWarnings.push({ repo: source.repo, skipped, reasons: (err ?? entry).skips });
        if (source.auto) summary.starred.skippedManifests += skipped;
      }
      if (err) {
        if (accessDenied(err)) {
          if (!source.auto) revoked.add(source.id);
          if (err.code === "not_public") privateStars.add(source.id);
        } else entry = previous;
        summary.errors.push(failure(source.repo, err, Boolean(entry)));
        if (!entry) { summary.failed++; return; }
        summary.stale++;
      } else {
        if (source.auto && !entry.records.length) {
          this.#starHistory.get(source.repo).empty = entry;
          return;
        }
        if (previous?.commit === entry.commit) summary.unchanged++;
        else summary.updated++;
      }
      if (source.auto) summary.starred.repositories.push(source.repo);
      count += entry.records.length;
      bytes += entry.bytes;
      next.set(entry.id, entry);
    };
    // Inspect trees concurrently. Reserve catalog capacity in config order before
    // starting expensive downloads, then release unused space when a source fails.
    const batch = async sources => {
      const plans = await Promise.allSettled(sources.map(s =>
        this.#index.prepare(s, this.#snapshots.get(s.id) ?? (s.auto ? previousScans.get(s.repo)?.empty : undefined))));
      let pending = [], reservedCount = 0, reservedBytes = 0;
      const flush = async () => {
        const results = await Promise.allSettled(pending.map(job => this.#load(job, checksById.get(job.source.id)?.commit)));
        results.forEach((result, i) => accept(pending[i].source, { entry: result.value, err: result.reason }));
        pending = [];
        reservedCount = reservedBytes = 0;
      };
      for (const [i, plan] of plans.entries()) {
        const source = sources[i];
        if (plan.status === "rejected") {
          await flush();
          accept(source, { err: plan.reason });
          continue;
        }
        const job = plan.value;
        const old = this.#snapshots.get(source.id);
        const growth = Math.max(0, job.count - (old?.records.length ?? 0));
        const extraBytes = Math.max(0, job.bytes - (old?.bytes ?? 0));
        if (!fits(reservedCount + growth, reservedBytes + extraBytes)) await flush();
        if (!fits(growth, extraBytes)) {
          accept(source, { err: { code: "catalog_limit" } });
          continue;
        }
        pending.push({ source, load: job.load });
        reservedCount += growth;
        reservedBytes += extraBytes;
      }
      await flush();
    };
    for (let i = 0; i < this.#sources.length; i += MAX.concurrency)
      await batch(this.#sources.slice(i, i + MAX.concurrency));

    if (listing) {
      const { candidates = [], queue, history, priorityCount, cachedEmpty = 0, listed = 0, pageLimitReached = false, err } = await listing;
      const stars = summary.starred = { listed, candidates: candidates.length, inspected: 0, probes: 0, cachedEmpty,
        repositories: [], skippedManifests: 0, pageLimitReached, inspectionLimitReached: false };
      if (privateRepos.size) {
        for (const old of [...this.#snapshots.values(), ...pendingBefore.values()]) {
          if (!old.auto || !privateRepos.has(old.repo.toLowerCase())) continue;
          privateStars.add(old.id);
          this.#pendingStars.delete(old.id);
        }
      }
      if (err) {
        // A failed page is not proof that a user unstarred the missing repositories.
        for (const old of this.#snapshots.values()) {
          if (!old.auto || err.status === 401 || privateStars.has(old.id)) continue;
          next.set(old.id, old);
          stars.repositories.push(old.repo);
          summary.stale++;
        }
        summary.errors.push(failure("starred", err, stars.repositories.length > 0));
      } else {
        this.#starHistory = history;
        const inspect = Math.min(queue.length, limit * 3);
        while (stars.inspected < inspect && stars.repositories.length < limit) {
          const size = Math.min(MAX.concurrency, limit - stars.repositories.length, inspect - stars.inspected);
          const sources = [];
          for (const {repo, stamp} of queue.slice(stars.inspected, stars.inspected + size)) {
            history.set(repo, { attempted: Date.now(), stamp });
            try {
              const source = autoSource(repo, ids);
              ids.add(source.id);
              const err = checksById.get(source.id)?.err;
              if (err) {
                if (!accessDenied(err)) this.#pendingStars.set(source.id, this.#persisted.get(source.id));
                accept(source, { err });
              } else sources.push(source);
            } catch {
              summary.failed++;
              summary.errors.push({ repo, reason: "source_id_collision", servingPreviousSnapshot: false });
            }
          }
          stars.inspected += size;
          await batch(sources);
        }
        stars.probes = Math.max(0, stars.inspected - priorityCount);
        stars.inspectionLimitReached = stars.inspected + cachedEmpty < candidates.length;
      }
    }
    // Do not publish an unsuccessful build or replace the disk index. A later
    // attempt still needs any deferred stars not already activated above.
    if (!next.size && summary.errors.length) {
      for (const id of this.#snapshots.keys()) pendingBefore.delete(id);
      this.#pendingStars = pendingBefore;
      if (privateStars.size) await this.#withdrawPrivateStars(privateStars, summary);
      const served = new Set([...this.#snapshots.values()].map(s => s.repo));
      for (const item of summary.errors)
        if (served.has(item.repo)) item.servingPreviousSnapshot = true;
      Object.assign(summary, this.#stats(), { status: "failed", stale: this.#snapshots.size });
      throw Object.assign(new Error("Catalog unavailable."), { summary });
    }
    // Commit a usable update only after removing revoked manual caches. These
    // files can be served immediately at startup, before any visibility probes.
    for (const id of revoked) await this.#evict(id, summary);
    const previous = this.#snapshots;
    Object.assign(summary, this.#publish(next));
    if (this.#store) {
      try { await this.#persist(next, previous, summary); }
      catch { summary.errors.push({ reason: "cache_write_failed" }); }
    }
    summary.status = summary.errors.length ? "partial" : "ok";
    return summary;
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
      text: await this.#index.blob(r.meta.source.repo, f, MAX.asset),
      path,
      source: { ...r.meta.source, path: f.path },
    };
  }
}

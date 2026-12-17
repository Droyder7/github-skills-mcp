const API = "https://api.github.com";
const DEFAULT_COOLDOWN_MS = 60_000;
const ERROR_BODY_LIMIT = 64 * 1024;

function failure(message, extra) {
  return Object.assign(new Error(message), extra);
}
function httpError(status) {
  return failure(`GitHub request failed (HTTP ${status}).`, { status });
}
function rateLimitError(status, retryAt) {
  return failure(
    `GitHub API rate limit reached (HTTP ${status}). Retry at ${new Date(retryAt).toISOString()}.`,
    { status, retryAt },
  );
}
function apiUrl(path) {
  if (
    typeof path !== "string" ||
    path.length < 2 ||
    path.length > 4096 ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    /[\u0000-\u0020\u007f\\#]/.test(path)
  )
    throw new Error("Invalid GitHub API path.");
  let url;
  try {
    url = new URL(`${API}${path}`);
  } catch {
    throw new Error("Invalid GitHub API path.");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== API ||
    url.hostname !== "api.github.com" ||
    url.port ||
    url.username ||
    url.password
  )
    throw new Error("Invalid GitHub API path.");
  return url.href;
}
function checkLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Invalid GitHub response size limit.");
}
async function boundedJson(response, limit) {
  if (!response.body?.getReader) throw new Error("Missing GitHub response body.");
  const reader = response.body.getReader();
  let n = 0;
  const pieces = [];
  try {
    if (Number(response.headers?.get("content-length")) > limit)
      throw new Error("GitHub response exceeds size limit.");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > limit) throw new Error("GitHub response exceeds size limit.");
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
async function cancelBody(response) {
  try {
    if (response.body && !response.body.locked) await response.body.cancel();
  } catch {}
}
function header(response, name) {
  try {
    return response.headers?.get?.(name);
  } catch {
    return null;
  }
}
function parseRetryAfter(value, now) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v) return null;
  if (/^\d+(?:\.\d+)?$/.test(v)) {
    const seconds = Number(v);
    if (!Number.isFinite(seconds)) return null;
    return now + Math.ceil(seconds * 1000);
  }
  const date = Date.parse(v);
  return Number.isFinite(date) ? date : null;
}
function parseReset(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!/^\d+$/.test(v)) return null;
  const epoch = Number(v);
  return Number.isFinite(epoch) ? epoch * 1000 : null;
}

/** Minimal GitHub REST client with bounded responses and shared concurrency. */
export class GitHubClient {
  #fetch;
  #token;
  #limit;
  #active = 0;
  #queue = [];
  #cooldownUntil = 0;
  #cooldownStatus = 429;
  constructor({
    fetchImpl = globalThis.fetch,
    token = process.env.GITHUB_TOKEN,
    concurrency = 6,
  } = {}) {
    if (typeof fetchImpl !== "function")
      throw new Error("Fetch implementation required.");
    if (token != null && typeof token !== "string")
      throw new Error("Invalid GitHub token.");
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw new Error("Concurrency must be a positive integer.");
    if (token && /[\r\n]/.test(token)) throw new Error("Invalid GitHub token.");
    this.#fetch = fetchImpl;
    this.#token = token ?? "";
    this.#limit = Math.min(concurrency, 6);
  }
  #acquire() {
    if (this.#active < this.#limit) {
      this.#active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#queue.push(resolve));
  }
  #release() {
    const next = this.#queue.shift();
    if (next) next();
    else this.#active--;
  }
  #setCooldown(retryAt, status) {
    if (retryAt > this.#cooldownUntil) {
      this.#cooldownUntil = retryAt;
      this.#cooldownStatus = status;
    }
  }
  #checkCooldown() {
    if (Date.now() < this.#cooldownUntil)
      throw rateLimitError(this.#cooldownStatus, this.#cooldownUntil);
  }
  async #handleFailure(response) {
    const status = response.status;
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      await cancelBody(response);
      throw new Error("Invalid GitHub response.");
    }
    if (status === 403 || status === 429) {
      const retryAfter = header(response, "retry-after");
      const reset = header(response, "x-ratelimit-reset");
      const remaining = header(response, "x-ratelimit-remaining");
      let rateLimited =
        status === 429 ||
        (typeof retryAfter === "string" && retryAfter.trim() !== "") ||
        (typeof remaining === "string" && remaining.trim() === "0");
      if (status === 403 && !rateLimited) {
        let message = "";
        try {
          const data = await boundedJson(response, ERROR_BODY_LIMIT);
          if (typeof data?.message === "string") message = data.message;
        } catch {}
        if (/rate[ -]?limit|\babuse\b|\bsecondary\s+(?:limit|throttl)|\btoo many requests\b/i.test(message)) rateLimited = true;
        else {
          await cancelBody(response);
          // Some GitHub 403 responses are unlabelled throttles. Do not evict
          // a previously readable repository on an ambiguous error.
          const err = httpError(status);
          if (/resource not accessible by (?:integration|personal access token)|\b(?:access|permission) denied\b|\binsufficient permissions?\b/i.test(message))
            err.accessDenied = true;
          throw err;
        }
      }
      if (rateLimited) {
        await cancelBody(response);
        const now = Date.now();
        // A secondary limit may include the unrelated hourly reset even with quota left.
        const after = parseRetryAfter(retryAfter, now);
        const resetAt = remaining === "0" ? parseReset(reset) : null;
        const deadline = Math.max(after ?? 0, resetAt ?? 0);
        const retryAt = deadline > now && Number.isFinite(new Date(deadline).getTime())
          ? deadline : now + DEFAULT_COOLDOWN_MS;
        this.#setCooldown(retryAt, status);
        throw rateLimitError(status, retryAt);
      }
    }
    await cancelBody(response);
    throw httpError(status);
  }
  async request(path, limit) {
    const url = apiUrl(path);
    checkLimit(limit);
    this.#checkCooldown();
    await this.#acquire();
    try {
      this.#checkCooldown();
      const headers = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "github-skills-mcp",
      };
      if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
      let response;
      try {
        response = await this.#fetch(url, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers,
        });
      } catch {
        throw new Error("GitHub request failed or timed out.");
      }
      if (!response || typeof response !== "object")
        throw new Error("GitHub request failed or timed out.");
      if (!response.ok) await this.#handleFailure(response);
      let hasNext = false;
      try {
        hasNext = /;\s*rel="next"(?:\s*[,;]|\s*$)/i.test(
          response.headers?.get("link") ?? "",
        );
      } catch {}
      try {
        const body = await boundedJson(response, limit);
        return { body, hasNext };
      } catch {
        throw new Error("Invalid, timed-out or oversized GitHub response.");
      }
    } finally {
      this.#release();
    }
  }
}

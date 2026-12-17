import test from "node:test";
import assert from "node:assert/strict";
import { GitHubClient } from "../src/github.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body, { status = 200, headers = {} } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

test("sends authorized reads to api.github.com with safe defaults", async () => {
  const calls = [];
  const client = new GitHubClient({
    token: "secret-token",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return json({ ok: true }, {
        headers: { link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"' },
      });
    },
  });
  const a = await client.request("/repos/a/b/commits/main", 1000);
  const b = await client.request("/user/starred?per_page=100", 1000);
  assert.deepEqual(a, { body: { ok: true }, hasNext: true });
  assert.deepEqual(b, { body: { ok: true }, hasNext: true });
  assert.equal(calls[0].url, "https://api.github.com/repos/a/b/commits/main");
  assert.equal(calls[1].url, "https://api.github.com/user/starred?per_page=100");
  for (const { init } of calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, "Bearer secret-token");
    assert.equal(init.headers.Accept, "application/vnd.github+json");
    assert.equal(init.headers["X-GitHub-Api-Version"], "2022-11-28");
    assert.equal(init.headers["User-Agent"], "github-skills-mcp");
  }
  const anonymousCalls = [];
  const anon = new GitHubClient({
    token: "",
    fetchImpl: async (url, init) => {
      anonymousCalls.push(init);
      return json([]);
    },
  });
  const res = await anon.request("/user/starred", 1000);
  assert.deepEqual(res, { body: [], hasNext: false });
  assert.equal("Authorization" in anonymousCalls[0].headers, false);
});

test("does not retry HTTP failures anonymously and keeps errors sanitized", async () => {
  let calls = 0;
  const client = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return json({ message: "Bad credentials secret-body" }, { status: 401 });
      return json({ ok: true });
    },
  });
  await assert.rejects(
    client.request("/repos/a/b/commits/main", 1000),
    (err) => {
      assert.equal(err.status, 401);
      assert.equal("retryAt" in err, false);
      assert.doesNotMatch(err.message, /secret-token|secret-body/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("plain forbidden is an HTTP error, not a global cooldown", async () => {
  let calls = 0;
  const client = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      calls++;
      if (calls === 1)
        return json({ message: "Resource not accessible secret-body" }, { status: 403 });
      return json({ ok: true });
    },
  });
  await assert.rejects(
    client.request("/repos/private/repo", 1000),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal("retryAt" in err, false);
      assert.equal("accessDenied" in err, false);
      assert.doesNotMatch(err.message, /secret-token|secret-body/);
      return true;
    },
  );
  assert.deepEqual(await client.request("/repos/private/repo", 1000), {
    body: { ok: true },
    hasNext: false,
  });
  assert.equal(calls, 2);
});

test("headerless abuse and secondary throttles take precedence over denial wording", async () => {
  for (const message of ["Access denied by abuse detection mechanism", "Secondary throttling", "Too many requests"]) {
    let calls = 0;
    const client = new GitHubClient({ fetchImpl: async () => {
      calls++;
      return json({ message }, { status: 403 });
    } });
    for (const path of ["/repos/a/b", "/repos/c/d"])
      await assert.rejects(client.request(path, 1000), err =>
        err.status === 403 && err.retryAt > Date.now() && !err.accessDenied && !err.message.includes(message));
    assert.equal(calls, 1);
  }
});

test("403 primary rate limit respects x-ratelimit-reset and fails fast during cooldown", async () => {
  let calls = 0;
  const resetSeconds = Math.floor(Date.now() / 1000) + 120;
  const client = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      calls++;
      return json({ message: "API rate limit exceeded secret-body" }, {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetSeconds),
        },
      });
    },
  });
  let first;
  await assert.rejects(
    client.request("/repos/a/b/git/trees/main?recursive=1", 1000),
    (err) => {
      first = err;
      assert.equal(err.status, 403);
      assert.equal(err.retryAt, resetSeconds * 1000);
      assert.doesNotMatch(err.message, /secret-token|secret-body/);
      return true;
    },
  );
  const before = Date.now();
  await assert.rejects(
    client.request("/repos/a/b/commits/main", 1000),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.retryAt, first.retryAt);
      return true;
    },
  );
  assert.ok(Date.now() - before < 500);
  assert.equal(calls, 1);
});

test("429 respects Retry-After and secondary 403 message triggers cooldown", async () => {
  let calls = 0;
  const now = Date.now();
  const client = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      calls++;
      if (calls === 1)
        return json({ message: "too many" }, {
          status: 429,
          headers: { "retry-after": "2" },
        });
      if (calls === 2)
        return json({ message: "You have exceeded a secondary rate limit." }, { status: 403 });
      return json({ ok: true });
    },
  });
  await assert.rejects(
    client.request("/user/starred", 1000),
    (err) => {
      assert.equal(err.status, 429);
      assert.ok(err.retryAt >= now + 2000 && err.retryAt <= Date.now() + 2100);
      assert.equal("retryAt" in err, true);
      return true;
    },
  );
  await assert.rejects(client.request("/user/starred", 1000), (err) => {
    assert.equal(err.status, 429);
    return true;
  });
  assert.equal(calls, 1);

  const secondNow = Date.now();
  const second = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      calls++;
      return json({ message: "You have exceeded a secondary rate limit." }, { status: 403 });
    },
  });
  await assert.rejects(second.request("/repos/a/b", 1000), (err) => {
    assert.equal(err.status, 403);
    assert.ok(err.retryAt >= secondNow + 59_000 && err.retryAt <= Date.now() + 61_000);
    return true;
  });
  const callsAfter = calls;
  await assert.rejects(second.request("/repos/a/b", 1000), (err) => {
    assert.equal(err.status, 403);
    assert.equal("retryAt" in err, true);
    return true;
  });
  assert.equal(calls, callsAfter);
});

test("queued requests fail fast when the in-flight request hits a rate limit", async () => {
  let calls = 0;
  let release;
  let started;
  const startedPromise = new Promise((resolve) => (started = resolve));
  const client = new GitHubClient({
    token: "secret-token",
    concurrency: 1,
    fetchImpl: async () => {
      calls++;
      started();
      await new Promise((resolve) => (release = resolve));
      return json({ message: "rate limit" }, {
        status: 429,
        headers: { "retry-after": "60" },
      });
    },
  });
  const first = client.request("/repos/a/b/commits/main", 1000);
  await startedPromise;
  const queued = client.request("/repos/a/b/git/trees/main", 1000);
  const queuedCheck = assert.rejects(queued, (err) => {
    assert.equal(err.status, 429);
    assert.equal(typeof err.retryAt, "number");
    return true;
  });
  release();
  await assert.rejects(first, (err) => {
    assert.equal(err.status, 429);
    return true;
  });
  const before = Date.now();
  await queuedCheck;
  assert.ok(Date.now() - before < 500);
  assert.equal(calls, 1);
});

test("bounds concurrency across fetch and body reads with a max of six", async () => {
  for (const [concurrency, count] of [[2, 6], [10, 12]]) {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const payload = new TextEncoder().encode('{"ok":true}');
    const client = new GitHubClient({
      token: "",
      concurrency,
      fetchImpl: async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        let finished = false;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                async read() {
                  if (finished) {
                    active--;
                    return { done: true };
                  }
                  finished = true;
                  await sleep(15);
                  return { done: false, value: payload };
                },
                async cancel() {
                  active--;
                },
                releaseLock() {},
              };
            },
          },
        };
      },
    });
    const results = await Promise.all(
      Array.from({ length: count }, (_, i) => client.request(`/repos/a/b/${i}`, 1000)),
    );
    assert.equal(results.length, count);
    assert.equal(calls, count);
    assert.ok(maxActive <= Math.min(concurrency, 6), `max active ${maxActive}`);
  }
});

test("rejects hostile paths and invalid limits without fetching", async () => {
  let calls = 0;
  const client = new GitHubClient({
    token: "",
    fetchImpl: async () => {
      calls++;
      return json({});
    },
  });
  const badPaths = [
    null,
    123,
    "",
    "/",
    "repos/a/b",
    "https://evil.test/repos/a/b",
    "//evil.test/repos/a/b",
    "/\\evil.test/repos/a/b",
    "/repos/a b",
    "/repos/a\nb",
    "/repos/a#fragment",
    `/${"a".repeat(5000)}`,
  ];
  for (const path of badPaths)
    await assert.rejects(client.request(path, 100), /Invalid GitHub API path/);
  for (const limit of [0, -1, 1.5, NaN, Infinity])
    await assert.rejects(client.request("/repos/a/b", limit), /Invalid GitHub response size limit/);
  assert.equal(calls, 0);
});

test("bounds response bodies and sanitizes malformed or failed responses", async () => {
  const secret = "response-secret-payload";
  const tooLarge = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => json({ data: secret.repeat(20) }),
  });
  await assert.rejects(tooLarge.request("/repos/a/b", 64), (err) => {
    assert.match(err.message, /Invalid, timed-out or oversized/);
    assert.doesNotMatch(err.message, /secret-token|response-secret/);
    assert.equal("status" in err, false);
    return true;
  });

  const contentLength = new GitHubClient({
    token: "",
    fetchImpl: async () =>
      json({ ok: true }, { headers: { "content-length": "1000" } }),
  });
  await assert.rejects(contentLength.request("/repos/a/b", 100), /Invalid, timed-out or oversized/);

  const invalidJson = new GitHubClient({
    token: "",
    fetchImpl: async () => new Response(`{bad ${secret}`, { status: 200 }),
  });
  await assert.rejects(invalidJson.request("/repos/a/b", 1000), (err) => {
    assert.match(err.message, /Invalid, timed-out or oversized/);
    assert.doesNotMatch(err.message, /response-secret/);
    return true;
  });

  const missingBody = new GitHubClient({
    token: "",
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: null }),
  });
  await assert.rejects(missingBody.request("/repos/a/b", 1000), /Invalid, timed-out or oversized/);

  const network = new GitHubClient({
    token: "secret-token",
    fetchImpl: async () => {
      throw new Error(`network failure secret-token ${secret}`);
    },
  });
  await assert.rejects(network.request("/repos/a/b", 1000), (err) => {
    assert.match(err.message, /GitHub request failed or timed out/);
    assert.doesNotMatch(err.message, /secret-token|response-secret/);
    assert.equal("status" in err, false);
    return true;
  });

  const notFound = new GitHubClient({
    token: "",
    fetchImpl: async () => json({ message: secret }, { status: 404 }),
  });
  await assert.rejects(notFound.request("/repos/a/b", 1000), (err) => {
    assert.equal(err.status, 404);
    assert.equal("retryAt" in err, false);
    assert.doesNotMatch(err.message, /response-secret/);
    return true;
  });
});

test("a secondary limit uses Retry-After while the primary quota is still available", async () => {
  const now = Date.now();
  const client = new GitHubClient({token:"", fetchImpl:async () => json({}, {
    status:403, headers:{"retry-after":"5","x-ratelimit-remaining":"1000",
      "x-ratelimit-reset":String(Math.floor(now/1000)+3000)},
  })});
  await assert.rejects(client.request("/user/starred",1000), err =>
    err.retryAt >= now+5000 && err.retryAt <= Date.now()+5000);
});

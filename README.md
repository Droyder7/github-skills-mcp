# GitHub Skills MCP

A read-only Model Context Protocol server that exposes Agent Skills stored in repositories you explicitly configure on GitHub, or from the public stars of a GitHub user you opt into. Run it locally over stdio or [host it over HTTPS](#hosted-remote-access). The server treats repository content as data: it does not clone or execute skills and does not follow instructions inside them.

## Quick start

Requires Node.js 22+ and access to the GitHub REST API.

```sh
npm ci --ignore-scripts
cp skills.example.json skills.local.json
npm start -- --config skills.local.json
```

For real use, launch `node src/cli.mjs --config <file>` from an MCP client rather than typing into the stdio transport. Many MCP clients accept configuration like this (use absolute paths):

```json
{
  "mcpServers": {
    "github-skills": {
      "command": "node",
      "args": [
        "/absolute/path/github-skills-mcp/src/cli.mjs",
        "--config",
        "/absolute/path/github-skills-mcp/skills.local.json"
      ]
    }
  }
}
```

## Local HTTP transport

For an MCP client on the same machine, set a separate random `SKILLS_MCP_HTTP_TOKEN` of at least 32 characters in the server environment, then run:

```sh
npm start -- --config skills.local.json --http --port 3333
```

Use `http://127.0.0.1:3333/mcp` and set the client's `Authorization: Bearer <value>` to that same local token. This stateless Streamable HTTP mode always binds to loopback, even when hosted environment variables are set. Use a different token from your GitHub credential.

## Hosted remote access

Use this setup for trusted clients that support **Streamable HTTP with a custom Authorization header**. Everyone with the shared token can read the entire configured catalog, including any private skills. There is no OAuth login or per-user access control.

### Deploy with Docker Compose

Point a DNS name at a host with Docker Compose and allow inbound TCP ports 80 and 443. The included [Caddy configuration](Caddyfile) handles [automatic HTTPS](https://caddyserver.com/docs/automatic-https). Only Caddy publishes ports. Keep the Compose network private and do not publish the Node port.

From a fresh checkout on that host, replace `skills.example.com` below with your domain. Use a lowercase HTTPS origin without a path or trailing slash.

```sh
cp skills.example.json skills.local.json
# Review skills.local.json before starting. The example uses only public sources.
(
  umask 077
  set -C
  printf 'SKILLS_MCP_PUBLIC_ORIGIN=https://skills.example.com\nSKILLS_MCP_HTTP_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env
)
docker compose up --build -d
docker compose logs --tail=30 mcp proxy
```

Wait for `Catalog ready.` in the MCP logs. The container runs as the Node user, mounts `skills.local.json` read-only, and refreshes hourly. Keep the config readable by that user. The image excludes the local config and `.env`. For private sources, authenticated stars or more API quota, add a minimally scoped, read-only `SKILLS_MCP_GITHUB_TOKEN` to `.env`. Compose passes it to the MCP service as `GITHUB_TOKEN`. Keep both secrets out of Git and share only the MCP token with clients.

After changing the config or rotating the token, run `docker compose up -d --force-recreate mcp` and update clients if needed. Use `docker compose down` to stop the stack while preserving Caddy's certificate volumes and the optional catalog cache.

### Connect and verify

Set the client URL to `https://skills.example.com/mcp` and send `Authorization: Bearer <SKILLS_MCP_HTTP_TOKEN>` on every request. Store the value in the client's secret store. The endpoint accepts POST requests and rejects a supplied Origin that differs from the configured HTTPS origin. Cross-origin browser clients are unsupported.

With Node.js 22+ and the project dependencies installed, run the following from the checkout with the generated `.env` file. It verifies TLS and exercises discovery, instruction reads and an asset read when available.

```sh
node --env-file=.env test/live.mjs --hosted
```

From a separate machine with the origin and MCP token set in its environment, use `npm run smoke:hosted`. For a custom catalog, set `SKILLS_MCP_SMOKE_QUERY` to a matching search term. The default is `skill-creator`.

### Use an existing HTTPS proxy

Run `node src/cli.mjs --config skills.local.json --hosted` with `SKILLS_MCP_PUBLIC_ORIGIN` and `SKILLS_MCP_HTTP_TOKEN` set. The listener uses plain HTTP on `0.0.0.0`, with port precedence `--port`, then `PORT`, then `3333`. Only the trusted proxy should have network access to this port. Preserve the public Host, Origin and Authorization headers, and [overwrite X-Forwarded-Proto](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults) based on the actual connection. The server requires `https` in that header, which a direct caller could forge if the backend were publicly reachable. Forward `/mcp` without rewriting the path.

## Manage the catalog

The config file defines the source policy and can be kept in your own Git repository for review. Add one object per source, with a unique `id`, a GitHub `owner/repo`, an optional Git `ref` (branch, tag, or commit SHA), and optional repository-relative `paths` to scope discovery. Prefer a full commit SHA for an audited collection; using a branch lets new content appear on refresh. Do not put a GitHub token in this file. For private repos or a larger API budget, pass a minimally scoped, read-only `GITHUB_TOKEN` to the **server process** via your client or secret manager. A token is not needed for the public example under GitHub's anonymous limit.

```json
{
  "sources": [
    { "id": "public", "repo": "anthropics/skills", "ref": "main", "paths": ["skills/skill-creator", "skills/doc-coauthoring"] },
    { "id": "team", "repo": "your-org/your-skills", "paths": ["agent-skills"] }
  ]
}
```

The only top-level settings are `sources`, `starred`, `disabledSkills` and `cache`. Source entries accept `id`, `repo`, `ref` and `paths`. Unknown fields fail validation so a typo such as `path` cannot accidentally expose an entire repository.

Skill IDs include their source. For example, `public/skill-creator` and `team/skill-creator` are distinct. Edit the config and restart to change the selection. Run `npm start -- --config skills.local.json --check` to validate the catalog against GitHub, including any configured disk cache.

### Nested skills and supporting files

Manual and starred sources use the same recursive search for exact `SKILL.md` filenames. This includes skills at the repository root, in `<name>/`, `skills/`, `.agents/skills/`, `.claude/skills/`, and inside plugins or applications. Each manifest needs a valid name and description. Below the repository root, the name must match the containing directory.

To import just Playground from Anthropic's plugin collection, add this object to `sources`.

```json
{
  "id": "anthropic-plugins",
  "repo": "anthropics/claude-plugins-official",
  "paths": ["plugins/playground"]
}
```

`get_skill` lists up to 256 supported text files per skill. Files may sit beside the manifest or under any non-hidden subdirectory, including `templates/`. The nearest manifest owns a file, even if that manifest is skipped or disabled. A repository-root skill can therefore expose supported files across the repository. Review the source before sharing it, especially for private repositories. File extensions, path checks and byte limits still apply. The server fetches file contents only on demand.

## Discover skills from GitHub stars

Add a top-level `starred` block, with or without manual `sources`. The [starred example](skills.starred.example.json) follows the token owner's stars.

```json
{
  "starred": {
    "user": "me",
    "maxPages": 20,
    "maxRepos": 64,
    "maxProbes": 8,
    "exclude": ["owner/repo-to-skip"]
  }
}
```

- `"user": "me"` (case-insensitive) requires `GITHUB_TOKEN` and uses `/user/starred`. Omitting `user` defaults to `"me"`. A GitHub username selects `/users/{username}/starred` and also works anonymously for public data. See [GitHub's starring API](https://docs.github.com/en/rest/activity/starring).
- When set, the token authenticates **all** GitHub reads, including listing pages, commits, trees, manifests and assets. Authentication failures never trigger an anonymous retry. Use the minimum permissions needed to read stars and repository contents.
- Only **public**, active, non-fork repositories qualify for automatic discovery. Private repositories require an explicit source. Explicit repositories take precedence. Use `starred.exclude` to skip an entire automatic repository.
- Previously imported repositories and those with skill-related names or topics, including Claude and Codex plugin repository names, get priority, newest stars first. Other eligible repositories get a turn as space allows. Discovery can include bundled skills, examples and test fixtures. Treat stars as bookmarks, never as trust endorsements.
- The defaults list up to 20 pages of 100 stars each and import up to 64 repositories. `maxPages` accepts 1–20 and `maxRepos` accepts 1–256. Manual sources consume the shared 256-source limit first. Inspection stops when all import slots fill or after three times the effective import limit. Add an explicit source for guaranteed selection.
- `maxProbes` limits additional repositories without a name or topic hint per refresh (0–256, default 8). Set it to 0 to disable these probes. Unseen repositories go first, then the least recently checked. Restarting resets this rotation. A fresh probe costs one commit lookup and one recursive tree request, plus downloads for any nonempty, size-eligible manifests. Authenticated imports also require a visibility check. The total API call count depends on what each repository contains.
- The server remembers empty results in memory for up to 24 hours while the [star listing](https://docs.github.com/en/rest/activity/starring) reports the same push time and default branch. Missing metadata disables this shortcut. Imported skills still get commit and visibility checks.
- Check `starred.probes` and `starred.cachedEmpty` for probe and reuse counts. `starred.pageLimitReached` and `starred.inspectionLimitReached` indicate incomplete coverage.

### Disable specific skills

Use the top-level `disabledSkills` array for both manual and starred sources. Choose the scope of each entry.

- `owner/repo/skill` hides that skill in the specified GitHub repository. Owner and repository names are case-insensitive.
- `source-id/skill` hides an exact ID from `search_skills`, including generated starred IDs.
- `skill` hides every skill with that name across all sources.

```json
{
  "sources": [
    { "id": "team", "repo": "your-org/your-skills" }
  ],
  "disabledSkills": ["your-org/your-skills/old-review", "team/experimental", "scratchpad"]
}
```

The filter applies to search, instructions and direct asset reads, including after a disk restore. Restart after editing the filters. The server applies them to the existing index without invalidating cached manifests. Disabled skills still count toward indexing limits and their public manifests may be in the local cache. There are no wildcard matches. The report counts each hidden skill once, even if several rules match it, and lists unused rules under `unmatchedDisabledSkills`.

## Refresh and recovery

Startup indexing runs in the background. Retry a tool call if indexing is still in progress. On Unix, send `SIGHUP` to refresh the current configuration. Use `--refresh-seconds 3600` for hourly refresh. The CLI defaults to manual refresh and the Docker image defaults to hourly.

Each refresh resolves the commit and root tree SHA for each selected repository. An unchanged tree reuses the indexed records, even when a new commit needs to appear in results. A changed tree reuses matching manifest blobs. With a token, publishing a starred repository also requires a public visibility check on `/repos/{owner}/{repo}`. This check still runs for unchanged commits because repositories can become private without a commit. The server keeps at most six GitHub reads in flight, including asset requests.

The server publishes the completed refresh in one step. Existing repositories keep enough space for their previous snapshots while the server evaluates updates. If growth exceeds the skill or byte budget, the growing repository keeps its previous revision and reports `catalog_limit`.

- A timeout, upstream failure or update with only invalid manifests keeps the affected source's previous snapshot if available. Other sources can update. A source without a usable snapshot is skipped.
- If errors leave no usable sources, the refresh reports `failed` and keeps the last catalog and disk snapshots. Cached stars awaiting verification remain hidden and can be retried. A successful empty listing still clears the previous selection. A confirmed private star is always withdrawn.
- When a partial refresh drops a manual source after a 401, 404, 410 or explicit permission denial, the server removes its cached file before publishing the update. An ambiguous 403 keeps the last good snapshot. A 403 indicating abuse detection or secondary throttling triggers the shared cooldown.
- GitHub [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) pause new requests until the indicated retry time. Cached reads continue. The next scheduled or manual refresh can retry after the pause.

Server stderr and `--check` report `status`, `updated`, `unchanged`, `stale`, `failed`, source and skill counts, and sanitized errors. `retryAt` is Unix time in milliseconds. A partial catalog is usable. `--check` exits nonzero for partial or failed results. Both source types skip empty, oversized, invalid and duplicate manifests individually. See `skippedManifests` for the total, `manifestWarnings` for counts by repository and reason, and `starred.skippedManifests` for the automatic subset. Warnings alone allow a successful check. For duplicate names within one source, the previous valid path wins when available. Otherwise the first valid path in lexical order wins. Use separate source IDs and scoped paths to expose both.

## Optional disk cache

Add a top-level `cache` object. With Compose, use the directory mounted on the persistent `skills_cache` volume.

```json
{
  "cache": {
    "directory": "/data/github-skills-mcp",
    "maxAgeSeconds": 86400
  }
}
```

For local use choose a private, writable directory such as `.skills-cache`. Relative paths resolve from the server's working directory. Use a separate directory for each instance. The server manages the `snapshots-v1` subdirectory and atomically replaces individual JSON files. Omit `cache` to keep everything in memory.

On startup, cached **explicit sources** are available immediately. Cached **starred sources** stay hidden until a fresh listing confirms membership and public visibility. Authenticated stars also require a successful repository visibility check. If GitHub is unavailable at startup, the server keeps those files for a later retry. Once verified, cached skills can be served while the server checks for new commits.

`maxAgeSeconds` defaults to one day and limits disk restore age. Stale in-memory fallback during an outage has no time limit. Expired, corrupt and incompatible files are skipped. Changing `sources`, `starred` or the GitHub token invalidates prior snapshots. Changing only `disabledSkills` reuses them.

Cache files contain public skill bodies and asset metadata. Asset contents are fetched on demand. Private explicit sources stay in memory. With a token, the server checks explicit repository visibility before saving. A temporary failure of this check preserves the last verified public disk revision and its original timestamp. No bearer token or GitHub credential is written to disk. Protect the volume, including backups. Remove the managed directory while the server is stopped to discard cached data.

## Progressive discovery

| Stage | MCP tool | Returns |
| --- | --- | --- |
| Find a relevant skill | `search_skills` | Bounded, paginated metadata with repository path and resolved commit; no instruction bodies |
| Load one skill | `get_skill` | Its instructions and an asset manifest; no asset bodies |
| Fetch what you need | `read_skill_asset` | One text asset and source provenance |

Pass the returned `source.commit` as `commit` when opening a result or reading an asset to reject stale references instead of silently mixing revisions. Follow `nextCursor`, `nextOffset` and `nextAssetOffset` as needed. This fixed tool surface does not grow with the number of configured repositories. The server reads the GitHub tree and frontmatter to build the index. Use targeted scan roots and authenticated GitHub quotas for sizable collections. The server exposes the resolved commit with results so a consumer can detect a change between calls. Keep sources pinned to a commit if reproducibility across refreshes matters.

## Trust and limits

- GitHub repository content, including skill names, descriptions and scripts, is untrusted. Only enable repositories you intend to expose to a client. A skill's instructions do not grant the client extra permissions.
- The server never executes skills; an allowed script file can only be returned as text. It does not read arbitrary local files via a skill request.
- Clients with access to this server can read the selected catalog, including private source content if the server has access. Use separate instances/configs for different audiences; this is not a multi-tenant authorization service.
- Large repositories, binary files, Git submodules, symlinks, Git LFS assets, and arbitrary hosting are not part of the portable text-first experience. Use the scoped `paths` list to reduce manifest downloads; it does not bypass GitHub’s recursive-tree limits. The server accepts up to 256 sources and 5,000 indexed skills, with a 96 MiB combined manifest budget, 96 KiB per manifest and 128 KiB per text asset. Allow additional memory for parsing, assets, and old and new snapshots during refresh. The configuration file limit is 1 MiB.

## Verify

```sh
npm test
npm run benchmark
npm run smoke:live
```

The regular suite uses deterministic fixtures. The offline benchmark measures initial indexing, an unchanged refresh and a disk restore with 100 repositories and 5,000 synthetic skills. It reports request counts, elapsed time and process memory. Timings exclude real network latency. The optional live smoke test makes read-only calls to the example public GitHub repo through a real MCP stdio subprocess; it does not execute repository code. Pass a fixture config as an argument to the smoke test if desired: `npm run smoke:live -- /path/to/config.json`.

References: [Agent Skills specification](https://agentskills.io/specification), [MCP SDKs](https://modelcontextprotocol.io/docs/sdk), [GitHub Git trees API](https://docs.github.com/en/rest/git/trees), [GitHub starred repositories API](https://docs.github.com/en/rest/activity/starring#list-repositories-starred-by-a-user).

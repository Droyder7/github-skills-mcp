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

Wait for `Catalog ready.` in the MCP logs. The container runs as the Node user, mounts `skills.local.json` read-only, and refreshes hourly. Keep the config readable by that user. The image excludes the local config and `.env`. For private sources, add a minimally scoped, read-only `SKILLS_MCP_GITHUB_TOKEN` to `.env`. Compose passes it to the MCP service as `GITHUB_TOKEN`. Keep both secrets out of Git and share only the MCP token with clients.

After changing the config or rotating the token, run `docker compose up -d --force-recreate mcp` and update clients if needed. Use `docker compose down` to stop the stack while preserving Caddy's certificate volumes.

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

Names are namespaced by source: `public/skill-creator` and `team/skill-creator` are distinct. To remove a repo or change scan roots, edit the config and restart the server. To check a config before connecting a client, run `npm start -- --config skills.local.json --check`. Startup indexing is asynchronous; retry a tool call if the server says it is still indexing. Send `SIGHUP` to the server process on Unix to refresh the existing configuration, or set `--refresh-seconds 3600` for hourly refresh. A failed refresh keeps the last good catalog. There is no catalog write access over MCP and no admin web UI.

## Discover dedicated skills repos from GitHub stars

Add an optional top-level `starred` block. Replace the example username with the GitHub account whose **public** stars you want to follow:

```json
{
  "starred": {
    "user": "your-github-username",
    "maxPages": 5,
    "maxRepos": 12,
    "exclude": ["owner/repo-to-skip"]
  }
}
```

You can keep your existing `sources` alongside `starred`, or omit `sources` entirely. An explicit source takes precedence if it is also starred. Run `npm start -- --config skills.local.json --check` to preview the matched repositories, skill counts, skipped manifests, and whether the scan hit a page or inspection cap.

A starred repo is not automatically a skill source: it must be public, active, not a fork, and identify itself with a skill-oriented repository name or an Agent Skills topic. It must then have a valid `SKILL.md` at the root, in a top-level skill directory, or under `skills/` (including its conventional `.curated` and `.experimental` collections). Conventional application scaffolds and deeply bundled skills are excluded. This is deliberately conservative, not a guarantee of repository intent. Add a known dedicated repo under `sources` if it uses an unusual layout or name. Use `exclude` for any false positives. GitHub stars are bookmarks, not trust endorsements.

Pages are read newest-starred first, up to 100 entries per page. The defaults inspect up to five pages and import up to 12 repositories (within the 32-source total). Candidate inspection stops at three times the effective import cap; `--check` reports when a limit was hit rather than implying every star was inspected. Malformed metadata and oversized manifests are skipped for automatic sources; manual sources retain strict validation. The starred list and its repository/asset reads are always unauthenticated, so they cannot use the server's private-repo GitHub token. Anonymous GitHub API quotas apply; start with a smaller scope if rate-limited. On a listing or upstream failure the previous catalog remains available. Starring or unstarring a repo changes results at the next successful refresh.

## Progressive discovery

| Stage | MCP tool | Returns |
| --- | --- | --- |
| Find a relevant skill | `search_skills` | Bounded, paginated metadata with repository path and resolved commit; no instruction bodies |
| Load one skill | `get_skill` | Its instructions and an asset manifest; no asset bodies |
| Fetch what you need | `read_skill_asset` | One text asset and source provenance |

Pass the returned `source.commit` as `commit` when opening a result or reading an asset to reject stale references instead of silently mixing revisions. Follow `nextCursor`, `nextOffset` and `nextAssetOffset` as needed. This fixed tool surface does not grow with the number of configured repositories. The server reads the GitHub tree and frontmatter to build the index. Use targeted scan roots and authenticated GitHub quotas for sizable collections. The index is in memory; a cold start rebuilds it. The server exposes the resolved commit with results so a consumer can detect a change between calls. Keep sources pinned to a commit if reproducibility across refreshes matters.

## Trust and limits

- GitHub repository content, including skill names, descriptions and scripts, is untrusted. Only enable repositories you intend to expose to a client. A skill's instructions do not grant the client extra permissions.
- The server never executes skills; an allowed script file can only be returned as text. It does not read arbitrary local files via a skill request.
- Clients with access to this server can read the selected catalog, including private source content if the server has access. Use separate instances/configs for different audiences; this is not a multi-tenant authorization service.
- Large repositories, binary files, Git submodules, symlinks, Git LFS assets, and arbitrary hosting are not part of the portable text-first experience. Use the scoped `paths` list to reduce manifest downloads; it does not bypass GitHub’s recursive-tree limits. This implementation accepts up to 32 sources and 1,000 skills per instance, with 96 KiB per manifest and 128 KiB per text asset. For manual sources, invalid or oversized manifests fail the refresh rather than silently returning a partial catalog; narrow the configured paths if a repo contains incompatible skills. For a very large deployment add a durable index and a job-based refresh pipeline rather than increasing every limit.

## Verify

```sh
npm test
npm run smoke:live
```

The regular suite uses deterministic fixtures. The optional live smoke test makes read-only calls to the example public GitHub repo through a real MCP stdio subprocess; it does not execute repository code. Pass a fixture config as an argument to the smoke test if desired: `npm run smoke:live -- /path/to/config.json`.

References: [Agent Skills specification](https://agentskills.io/specification), [MCP SDKs](https://modelcontextprotocol.io/docs/sdk), [GitHub Git trees API](https://docs.github.com/en/rest/git/trees), [GitHub starred repositories API](https://docs.github.com/en/rest/activity/starring#list-repositories-starred-by-a-user).

# Static Bearer authentication for remote MCP in Executor

**Keep Bearer authentication and use a custom Executor app.** Executor can send `Authorization: Bearer <token>` during discovery and tool calls. Its [From an MCP server importer](https://executor.sh/docs/apps/add) has no field for that header. The findings below cover [Executor `e46ef28`](https://github.com/UsefulSoftwareCo/executor/commit/e46ef2876f518d3e181f4ed345033750d40ac0c1) and the Render service as checked on 2026-12-18.

## What worked

- **Live Render endpoint** — An anonymous Streamable HTTP `initialize` POST to `https://github-skills-mcp.onrender.com/mcp` returned HTTP 401 and `WWW-Authenticate: Bearer realm="github-skills"`. The paths `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` each returned 404. This matches [the server’s authentication checks](../src/cli.mjs#L74-L95).
- **Local compatibility test** — The example below passed strict TypeScript checking with the versions shown. I used the published Executor framework, changed the target to this repository’s loopback HTTP server, and supplied a test account with a disposable token and a [fixture catalog](../test/scale-fixture.mjs) extended with one text asset. The provider health check succeeded, an invalid token failed as unauthorized, and the router discovered and successfully called [all three tools](../src/server.mjs). Search returned a skill, its ID and commit opened the same revision, and the asset text matched the fixture.
- **Still unverified** — Executor Cloud deployment, its credential storage and outbound proxy, and an authenticated call to Render. The local test supplied account headers directly. No production credentials were used.

## Why URL import stops

- The [custom import schema](https://github.com/UsefulSoftwareCo/executor/blob/e46ef2876f518d3e181f4ed345033750d40ac0c1/packages/catalog/src/contracts/imports.ts#L4-L18) accepts `kind: "mcp"`, `name` and an HTTP(S) `url`. It excludes embedded credentials, query parameters, fragments and placeholders. Calling `tools.executor.apps.importCustom` gives no extra header option.
- The [probe](https://github.com/UsefulSoftwareCo/executor/blob/e46ef2876f518d3e181f4ed345033750d40ac0c1/packages/catalog/src/implementation/detection.ts#L199-L278) tries anonymous `initialize`, then `notifications/initialized` and `tools/list`. It never calls a tool. A 401 or 403 triggers OAuth discovery. A Bearer challenge alone does not establish OAuth support.
- The [importer](https://github.com/UsefulSoftwareCo/executor/blob/e46ef2876f518d3e181f4ed345033750d40ac0c1/packages/catalog/src/implementation/mcp.ts#L131-L159) generates an app for anonymous access or discoverable, supported OAuth. A Bearer challenge with no advertised OAuth yields [`agent_setup_required`](https://github.com/UsefulSoftwareCo/executor/blob/e46ef2876f518d3e181f4ed345033750d40ac0c1/packages/catalog/src/implementation/mcp.ts#L69-L85). If URL import is essential, the protected endpoint needs [usable OAuth metadata and authorization-code sign-in with PKCE S256](https://github.com/UsefulSoftwareCo/executor/blob/e46ef2876f518d3e181f4ed345033750d40ac0c1/packages/catalog/src/implementation/mcp.ts#L38-L62). Allowing anonymous discovery alone would leave protected tool calls without a token.

## Connect through a custom app

For the shortest route, use **Apps → Add app → From scratch**. [Executor’s setup instructions](https://executor.sh/docs/apps/add) describe the permissions needed by a connected agent. Use this description with the generated prompt.

> Create a private GitHub Skills app for https://github-skills-mcp.onrender.com/mcp using apps/mcp. Use a user account with a single secret token and bearer(token) restricted to github-skills-mcp.onrender.com. Use account.headers() in both mcpHealth and mcpRouter. Pass the account, cache and signal to the router. Give me the account connection link so I can enter the secret there.

In **Accounts → Connect new account**, enter only the value of `SKILLS_MCP_HTTP_TOKEN`. The app adds `Bearer `. Keep `GITHUB_TOKEN` on Render. Use the [account form](https://executor.sh/docs/security/credentials) to keep secrets out of prompts, source, URLs and command history.

The example uses [user accounts](https://executor.sh/docs/build/accounts) so each caller must connect an account. The [server has one shared token](../README.md#hosted-remote-access). Anyone holding it can read the entire configured catalog, including private sources. Keep the app personal unless sharing that access is intentional.

## Reproducible source option

Use this instead of generating the app with an agent. For [Executor Cloud](https://executor.sh/docs/build), run `executor apps login`, select the intended organization and check `executor apps framework`. In a separate folder called `github-skills-app`, save just the following two files. Pin `apps` to the version your host reports and check the [MCP peer dependency](https://executor.sh/docs/build/import) if it differs from the tested version.

**package.json**

```json
{
  "name": "github-skills-app",
  "private": true,
  "dependencies": {
    "apps": "0.0.1-beta.148",
    "@modelcontextprotocol/sdk": "1.32.1"
  }
}
```

**index.ts**

```ts
import { bearer, defineApp, defineProvider, object, router, secrets, string } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";

const url = "https://github-skills-mcp.onrender.com/mcp";
const skills = defineProvider({
  name: "GitHub Skills MCP",
  hosts: [new URL(url).hostname],
  auth: {
    token: secrets({
      label: "MCP token",
      fields: object({
        token: string({ description: "Enter SKILLS_MCP_HTTP_TOKEN without the Bearer prefix. Never enter a GitHub token." }),
      }),
      request: ({ token }) => [bearer(token)],
    }),
  },
  health: check => mcpHealth(check, { url, headers: check.account.headers() }),
});

export default defineApp({ user: { accounts: { skills } } }, async ctx => {
  if (!ctx.user) return { tools: router({}) };
  const account = ctx.user.accounts.skills;
  return {
    tools: await mcpRouter({
      url, account, headers: account.headers(), cache: ctx.cache, signal: ctx.signal,
    }),
  };
});
```

From the parent directory, create the app once and deploy it to the selected workspace. For later revisions, reuse the same app ID and run only the deploy command.

```sh
APP_ID=$(executor apps create --name "GitHub Skills" --files ./github-skills-app | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')
executor apps deploy --app "$APP_ID" --files ./github-skills-app
```

## Verify the connection

1. Link the account as described above. [Executor’s health check](https://executor.sh/docs/build/import) initializes and lists tools with credentials and checks for refusal without them. It runs no tools.
2. In the [Tools tab](https://executor.sh/docs/apps/tools), run `search_skills` with `{"limit":1}`. If the catalog is populated, use the first result’s `id` and `source.commit` as `id` and `commit` in `get_skill`. If it lists a text asset, pass the same values and the returned `path` to `read_skill_asset`.
3. If the dashboard works but the agent cannot see the tools, check that the [agent connection includes the app](https://executor.sh/docs/mcp/scoped-connections). If Render returns 401, check for a stale token or doubled Bearer prefix. A 403 points to the [HTTPS proxy, Host or Origin checks](../src/cli.mjs#L80-L85). Keep those checks enabled.

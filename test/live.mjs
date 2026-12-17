import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function hostedTransport() {
  const url = new URL(process.env.SKILLS_MCP_PUBLIC_ORIGIN);
  const token = process.env.SKILLS_MCP_HTTP_TOKEN;
  assert.equal(url.protocol, "https:");
  assert.ok(url.origin === process.env.SKILLS_MCP_PUBLIC_ORIGIN && token, "Set the HTTPS origin and MCP token");
  url.pathname = "/mcp";
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
  });
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = [resolve(root, "src/cli.mjs"), "--config", resolve(process.argv[2] ?? resolve(root, "skills.example.json"))];
const client = new Client({ name: "live-skills-smoke", version: "1.0.0" });
const mode = process.argv[2] === "--hosted" ? "hosted" : "stdio";
const transport = mode === "hosted" ? hostedTransport() : new StdioClientTransport({
  command: process.execPath,
  args,
  cwd: root,
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => [
    "PATH", "HOME", "GITHUB_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"
  ].includes(key))),
  stderr: "inherit"
});
const payload = (r) => {
  assert.equal(r.isError ?? false, false, JSON.stringify(r.content));
  return r.structuredContent ?? JSON.parse(r.content[0].text);
};
try {
  await client.connect(transport, { timeout: 60_000 });
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ["get_skill", "read_skill_asset", "search_skills"]);
  const query = { name: "search_skills", arguments: { query: process.env.SKILLS_MCP_SMOKE_QUERY ?? "skill-creator", limit: 3 } };
  const deadline = Date.now() + 55_000;
  let result;
  do {
    result = await client.callTool(query);
    if (!result.isError || !result.content.some((part) => part.type === "text" && part.text.includes("still indexing"))) break;
    await sleep(500);
  } while (Date.now() < deadline);
  const index = payload(result);
  const hit = index.items.find((item) => item.id.endsWith("/skill-creator")) ?? index.items[0];
  assert.ok(hit?.id, JSON.stringify(index));
  assert.match(hit.source.commit, /^[0-9a-f]{40}$/);
  assert.equal("text" in hit, false);
  const detail = payload(await client.callTool({ name: "get_skill", arguments: { id: hit.id, commit: hit.source.commit } }));
  assert.ok((detail.instructions ?? detail.text)?.length > 20);
  const assets = detail.assets ?? detail.skill?.assets;
  assert.ok(Array.isArray(assets));
  if (assets.length > 0) {
    const target = assets.find((asset) => asset.path.endsWith(".md")) ?? assets[0];
    const read = payload(await client.callTool({ name: "read_skill_asset", arguments: { id: hit.id, path: target.path, commit: hit.source.commit } }));
    assert.ok(read.text?.length);
    assert.equal(read.source.commit, hit.source.commit);
    console.log(`Live GitHub + MCP ${mode}: searched, read instructions, and fetched one text asset from the same commit.`);
  } else {
    console.log(`Live GitHub + MCP ${mode}: searched and read instructions from one pinned commit (no text assets in chosen skill).`);
  }
} finally {
  await transport.close();
}

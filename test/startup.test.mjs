import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Catalog } from '../src/catalog.mjs';
import { collection } from './scale-fixture.mjs';

async function cachedCLI(t, fetchExpression) {
  const directory = await mkdtemp(join(tmpdir(), 'skills-cli-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const { sources, fetchImpl } = collection(1, 2);
  const config = { sources, cache:{ directory }, disabledSkills:['demo-0/guide-1'] };
  await new Catalog(config, { fetchImpl, token:'' }).refresh();
  const file = join(directory,'config.json');
  await writeFile(file, JSON.stringify(config));
  const offline = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = ' + fetchExpression);
  return ['--import',offline,'src/cli.mjs','--config',file];
}

test('stdio serves restored skills while the startup refresh is still pending', { timeout: 10000 }, async t => {
  const args=await cachedCLI(t, 'async () => new Promise(() => {})');
  const transport=new StdioClientTransport({command:process.execPath,args,env:{GITHUB_TOKEN:''},stderr:'pipe'});
  const client=new Client({name:'warm-start',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(transport);
  const result=await client.callTool({name:'search_skills',arguments:{}},undefined,{timeout:3000});
  assert.deepEqual(result.structuredContent.items.map(x=>x.id),['demo-0/guide-0']);
  const denied=await client.callTool({name:'get_skill',arguments:{id:'demo-0/guide-1'}});
  assert.equal(denied.isError,true);
});

test('--check reports a partial catalog and returns nonzero after a failed refresh', async t => {
  const args=await cachedCLI(t, "async () => new Response('upstream detail',{status:503})");
  const output=spawnSync(process.execPath,[...args,'--check'],{env:{},encoding:'utf8',timeout:5000});
  assert.equal(output.status,1);
  const report=JSON.parse(output.stdout);
  assert.equal(report.ok,false);
  assert.equal(report.status,'partial');
  assert.equal(report.stale,1);
  assert.equal(report.disabledSkills,1);
  assert.equal(report.errors[0].reason,'http_503');
  assert.doesNotMatch(output.stdout + output.stderr,/upstream detail/);
});

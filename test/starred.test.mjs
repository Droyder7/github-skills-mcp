import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Catalog } from '../src/catalog.mjs';

const origin='https://api.github.com';
const route = page => `/users/example-user/starred?per_page=100&page=${page}&sort=created&direction=desc`;
const row = (full_name, options={}) => ({ full_name, private:false, archived:false, fork:false, visibility:'public', ...options });
const manifest = (name) => `---\nname: ${name}\ndescription: Example ${name} skill\n---\n\n# ${name}\nRead-only fixture.\n`;
const dir = path => ({path, type:'tree', mode:'040000'});
function fixture() {
  const index = new Map(), calls = [];
  function reply(key, body, init={}) { index.set(key, [body, init]); }
  function pages(first, second) {
    reply(route(1), first, second ? {headers:{link:'<https://not-used.invalid/page>; rel="next", <https://not-used.invalid/last>; rel="last"'}} : {});
    if (second) reply(route(2), second);
  }
  function repo(name, entries, ref='HEAD') {
    const base = '/repos/'+name;
    const sha = createHash('sha1').update(name+ref).digest('hex');
    const treeSha = createHash('sha1').update('tree:'+name+ref).digest('hex');
    const tree = entries.map(entry => {
      if (!Array.isArray(entry)) return entry;
      const [path, value] = entry;
      const b = Buffer.from(value);
      const sha = createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
      reply(`${base}/git/blobs/${sha}`, {sha,size:b.length,encoding:'base64',content:b.toString('base64')});
      return {path, type:'blob', mode:'100644', sha, size:b.length};
    });
    reply(`${base}/commits/${ref}`, {sha,commit:{tree:{sha:treeSha}}});
    reply(`${base}/git/trees/${treeSha}?recursive=1`, {truncated:false,tree});
    return sha;
  }
  const fetchImpl = async (url, init) => {
    const u = new URL(url), path = u.pathname + u.search;
    assert.equal(u.origin,origin);
    assert.equal(init.method,'GET');
    assert.equal(init.redirect,'error');
    calls.push({path, authorization:init.headers.Authorization});
    return Response.json(...(index.get(path) ?? [{message:'not found'}, {status:404}]));
  };
  const catalog = (opts = {}, sources) => new Catalog({
    starred:{user:'example-user', ...opts}, ...(sources ? {sources} : {}),
  }, {fetchImpl, token:'explicit-only-fixture-token'});
  return { reply,pages,repo,calls,catalog };
}

test('starred discovery paginates locally and imports only dedicated public skill repos', async () => {
  const f=fixture();
  f.pages([
    row('some/normal-app'), row('some/skills-app'), row('some/private-skills',{private:true}),
    row('some/fork-skills',{fork:true}), row('some/archived-skills',{archived:true}),
    row('some/skip-skills'), row('some/bundled-skills'),
  ], [row('acme/cabinet',{topics:['agent-skills']}), row('someone/other-skills')]);
  f.repo('some/skills-app',[dir('app'), ['package.json','{}'], ['skills/read/SKILL.md',manifest('read')]]);
  f.repo('some/bundled-skills',[['.claude/skills/extra/SKILL.md',manifest('extra')]]);
  const commit=f.repo('acme/cabinet',[
    ['skills/.curated/notes/SKILL.md',manifest('notes')],
    ['skills/.curated/notes/references/layout.md','Useful layout'],
    ['skills/bogus/SKILL.md','invalid metadata'],
    ['skills/huge/SKILL.md','x'.repeat(110000)],
  ]);
  f.repo('someone/other-skills',[['labels/SKILL.md',manifest('labels')]]);
  const catalog=f.catalog({exclude:['SOME/SKIP-SKILLS']});
  const summary=await catalog.refresh();
  assert.deepEqual(summary.starred,{
    listed:9, candidates:4, inspected:4, repositories:['acme/cabinet','someone/other-skills'],
    skippedManifests:2, pageLimitReached:false, inspectionLimitReached:false,
  });
  const items=catalog.search().items;
  assert.deepEqual(items.map(x=>x.name).sort(), ['labels','notes']);
  const note=items.find(x=>x.name==='notes');
  assert.match(note.id,/^star-acme-cabinet-[a-z0-9]+\/notes$/);
  assert.equal(note.source.commit,commit);
  assert.equal((await catalog.read(note.id,'references/layout.md')).text,'Useful layout');
  for(const bad of ['normal-app','private-skills','fork-skills','archived-skills','skip-skills']) {
    assert.equal(f.calls.some(x=>x.path.startsWith('/repos/some/'+bad+'/')),false);
  }
  assert.ok(f.calls.every(call=>call.authorization===undefined));
});

test('explicit sources win and only they use the private GitHub token', async () => {
  const f=fixture();
  f.pages([row('ACME/DEMO-SKILLS'),row('acme/fresh-skills')]);
  f.repo('acme/demo-skills',[['skills/notes/SKILL.md',manifest('notes')]],'main');
  f.repo('acme/fresh-skills',[['SKILL.md',manifest('new-skill')]]);
  const catalog=f.catalog({},[{id:'manual',repo:'acme/demo-skills',ref:'main'}]);
  assert.equal((await catalog.refresh()).sources,2);
  assert.ok(catalog.search().items.some(x=>x.id==='manual/notes'));
  assert.ok(f.calls.filter(x=>x.path.startsWith('/repos/acme/demo-skills/')).every(x=>x.authorization==='Bearer explicit-only-fixture-token'));
  assert.ok(f.calls.filter(x=>!x.path.startsWith('/repos/acme/demo-skills/')).every(x=>x.authorization===undefined));
});

test('caps are visible and failed refresh preserves the last complete snapshot', async () => {
  const f=fixture();
  f.pages([row('acme/first-skills'), row('acme/second-skills')], [row('acme/older-skills')]);
  f.repo('acme/first-skills',[['SKILL.md',manifest('first')]]);
  const c=f.catalog({maxPages:1,maxRepos:1});
  const initial=await c.refresh();
  assert.equal(initial.starred.pageLimitReached,true);
  assert.equal(initial.starred.inspectionLimitReached,true);
  assert.equal(f.calls.some(x=>x.path===route(2)),false);
  assert.equal(f.calls.some(x=>x.path.startsWith('/repos/acme/second-skills')),false);
  f.reply(route(1),{message:'limited'},{status:403});
  await assert.rejects(c.refresh(), /HTTP 403/);
  assert.equal(c.search().items[0].name,'first');
  f.pages([]);
  assert.equal((await c.refresh()).skills,0);
  assert.deepEqual(c.search().items,[]);
});

test('starred config rejects untrusted URL-shaped names and unbounded settings', () => {
  const f=fixture();
  for (const opts of [
    {user:'https://github.com/example'}, {user:'a/b'}, {maxPages:21},
    {maxRepos:0}, {exclude:['https://invalid.example/skills']}, {private:true},
  ]) assert.throws(()=>f.catalog(opts), /starred/);
});

test('the existing MCP tools discover and open an automatically imported skill', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createServer } = await import('../src/server.mjs');
  const f=fixture();
  f.pages([row('acme/team-skills')]);
  const commit=f.repo('acme/team-skills',[
    ['skills/notes/SKILL.md',manifest('notes')],
    ['skills/notes/references/layout.md','Layout from starred repo.'],
  ]);
  const catalog=f.catalog();
  await catalog.refresh();
  const client=new Client({name:'starred-fixture',version:'0.1.0'});
  const server=createServer(catalog);
  const [peer,start]=InMemoryTransport.createLinkedPair();
  try {
    await server.connect(start);
    await client.connect(peer);
    const list=await client.callTool({name:'search_skills',arguments:{query:'notes'}});
    const note=list.structuredContent.items[0];
    assert.equal(note.source.repo,'acme/team-skills');
    assert.equal(note.source.commit,commit);
    assert.equal(note.instructions,undefined);
    const detail=await client.callTool({name:'get_skill',arguments:{id:note.id,commit}});
    assert.match(detail.structuredContent.instructions,/# notes/);
    const path=detail.structuredContent.assets[0].path;
    const read=await client.callTool({name:'read_skill_asset',arguments:{id:note.id,path,commit}});
    assert.equal(read.structuredContent.text,'Layout from starred repo.');
  } finally {
    await client.close();
    await server.close();
  }
});

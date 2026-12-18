import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { Catalog } from '../src/catalog.mjs';
import { planInspections } from '../src/starred.mjs';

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
    reply(base, row(name));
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
    const [body, options] = index.get(path) ?? [{message:'not found'}, {status:404}];
    return typeof body === 'function' ? body() : Response.json(body,options);
  };
  const catalog = (opts = {}, sources, token = 'fixture-token', extra = {}) => new Catalog({
    ...extra, starred:{user:'example-user', ...opts}, ...(sources ? {sources} : {}),
  }, {fetchImpl, token});
  return { reply,pages,repo,calls,catalog };
}

test('starred discovery paginates and finds skills in public apps and nested directories', async () => {
  const f=fixture();
  f.pages([
    row('some/normal-app'), row('some/skills-app'), row('some/private-skills',{private:true}),
    row('some/fork-skills',{fork:true}), row('some/archived-skills',{archived:true}),
    row('some/skip-skills'), row('some/bundled-skills'),
  ], [row('acme/cabinet',{topics:['agent-skills']}), row('someone/other-skills')]);
  f.repo('some/normal-app',[['.agents/skills/clone/SKILL.md',manifest('clone')]]);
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
    listed:9, candidates:5, inspected:5, probes:1, cachedEmpty:0,
    repositories:['some/skills-app','some/bundled-skills','acme/cabinet','someone/other-skills','some/normal-app'],
    skippedManifests:2, pageLimitReached:false, inspectionLimitReached:false,
  });
  const items=catalog.search().items;
  assert.deepEqual(items.map(x=>x.name).sort(), ['clone','extra','labels','notes','read']);
  const note=items.find(x=>x.name==='notes');
  assert.match(note.id,/^star-acme-cabinet-[a-z0-9]+\/notes$/);
  assert.equal(note.source.commit,commit);
  assert.equal((await catalog.read(note.id,'references/layout.md')).text,'Useful layout');
  for(const bad of ['private-skills','fork-skills','archived-skills','skip-skills']) {
    assert.equal(f.calls.some(x=>x.path.startsWith('/repos/some/'+bad+'/')),false);
  }
  assert.ok(f.calls.every(call=>call.authorization==='Bearer fixture-token'));
});

test('explicit sources win and all reads use the configured GitHub token', async () => {
  const f=fixture();
  f.pages([row('ACME/DEMO-SKILLS'),row('acme/fresh-skills')]);
  f.repo('acme/demo-skills',[['skills/notes/SKILL.md',manifest('notes')]],'main');
  f.repo('acme/fresh-skills',[['SKILL.md',manifest('new-skill')]]);
  const catalog=f.catalog({},[{id:'manual',repo:'acme/demo-skills',ref:'main'}]);
  assert.equal((await catalog.refresh()).sources,2);
  assert.ok(catalog.search().items.some(x=>x.id==='manual/notes'));
  assert.ok(f.calls.filter(x=>x.path.startsWith('/repos/acme/demo-skills/')).every(x=>x.authorization==='Bearer fixture-token'));
  assert.ok(f.calls.filter(x=>!x.path.startsWith('/repos/acme/demo-skills/')).every(x=>x.authorization==='Bearer fixture-token'));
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
  const partial=await c.refresh();
  assert.equal(partial.status,'partial');
  assert.equal(partial.stale,1);
  assert.equal(partial.errors[0].reason,'http_403');
  assert.equal(c.search().items[0].name,'first');
  f.pages([]);
  assert.equal((await c.refresh()).skills,0);
  assert.deepEqual(c.search().items,[]);
});

test('starred config rejects untrusted URL-shaped names and unbounded settings', () => {
  const f=fixture();
  for (const opts of [
    {user:'https://github.com/example'}, {user:'a/b'}, {maxPages:21},
    {maxRepos:0}, {maxProbes:-1}, {maxProbes:257}, {maxProbes:1.5}, {exclude:['https://invalid.example/skills']}, {private:true},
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
    ['skills/notes/templates/layout.md','Layout from starred repo.'],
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
    assert.equal(path,'templates/layout.md');
    const read=await client.callTool({name:'read_skill_asset',arguments:{id:note.id,path,commit}});
    assert.equal(read.structuredContent.text,'Layout from starred repo.');
  } finally {
    await client.close();
    await server.close();
  }
});

test('me uses the authenticated user endpoint and never imports private stars', async () => {
  const f = fixture();
  f.reply(route(1).replace('/users/example-user/', '/user/'), [
    row('acme/public-skills'), row('acme/private-skills', {private:true, visibility:'private'}),
  ]);
  f.repo('acme/public-skills', [['SKILL.md',manifest('notes')]]);
  assert.throws(() => f.catalog({user:'me'}, [], ''), /GITHUB_TOKEN/);
  const catalog = f.catalog({user:'me'});
  assert.equal((await catalog.refresh()).skills, 1);
  assert.ok(f.calls.every(c => c.authorization === 'Bearer fixture-token'));
  assert.ok(!f.calls.some(c => c.path.includes('private-skills')));
});

test('default authenticated discovery reaches 62 skill repos at the end of 1,845 stars', async () => {
  const f=fixture();
  const rows=Array.from({length:1845},(_,i)=>row(i<1783?'other/app-'+i:'acme/skills-'+i));
  for (const item of rows.slice(0,8)) f.repo(item.full_name,[]);
  for (const item of rows.slice(1783)) f.repo(item.full_name,[['SKILL.md',manifest('notes')]]);
  for (let offset=0;offset<rows.length;offset+=100) {
    const path=route(1+offset/100).replace('/users/example-user/', '/user/');
    const headers=offset+100<rows.length?{link:'<https://api.github.com/user/starred>; rel="next"'}:{};
    f.reply(path,rows.slice(offset,offset+100),{headers});
  }
  assert.throws(()=>f.catalog({user:undefined},[],''),/GITHUB_TOKEN/);
  const report=await f.catalog({user:undefined}).refresh();
  assert.equal(report.status,'ok');
  assert.equal(report.starred.listed,1845);
  assert.equal(report.starred.pageLimitReached,false);
  assert.equal(report.starred.inspectionLimitReached,true);
  assert.equal(report.starred.probes,8);
  assert.equal(report.starred.inspected,70);
  assert.equal(f.calls.filter(c=>c.path.startsWith('/repos/other/')).length,16);
  assert.equal(report.skills,62);
  assert.equal(f.calls.filter(c=>c.path.startsWith('/user/starred?')).length,19);
  assert.ok(f.calls.every(c=>c.authorization==='Bearer fixture-token'));
});

test('anonymous named discovery, exact disabled ID, unstar and public-to-private transitions', async () => {
  const f = fixture();
  const first=row('acme/first-skills'), second=row('acme/second-skills');
  f.pages([first,second]);
  for (const repo of [first,second]) f.repo(repo.full_name, [['SKILL.md',manifest('same')]]);
  const catalog = f.catalog({}, [], '');
  await catalog.refresh();
  const [a,b] = catalog.search().items;
  assert.ok(f.calls.every(c => c.authorization === undefined));
  const filtered = f.catalog({}, [], '', {disabledSkills:[a.id]});
  assert.equal((await filtered.refresh()).disabledSkills, 1);
  assert.deepEqual(filtered.search().items, [b]);
  assert.throws(() => filtered.get(a.id), /Unknown skill/);
  f.pages([{...second, private:true, visibility:'private'}]);
  assert.equal((await catalog.refresh()).skills, 0);
  assert.deepEqual(catalog.search().items, []);
});

test('name, repository and generated ID filters compose on the same cached stars', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-filter-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture();
  const first='Acme/Team.Skills', second='other/skills';
  f.pages([row(first),row(second)]);
  for (const repo of [first,second])
    f.repo(repo,[['notes/SKILL.md',manifest('notes')],['guide/SKILL.md',manifest('guide')]]);
  const create=disabledSkills=>f.catalog({}, [], 'fixture-token', {cache:{directory},disabledSkills});
  const original=create([]);
  await original.refresh();
  const {id}=original.search({query:'notes'}).items.find(item=>item.source.repo===first);
  f.calls.length=0;
  const filtered=create(['acme/team.skills/notes',id,'guide','ACME/Team.Skills/missing']);
  await filtered.restore();
  const result=await filtered.refresh();
  assert.equal(result.unchanged,2);
  assert.equal(result.disabledSkills,3);
  assert.deepEqual(result.unmatchedDisabledSkills,['ACME/Team.Skills/missing']);
  assert.deepEqual(filtered.search().items.map(item=>[item.source.repo,item.name]),[[second,'notes']]);
  assert.throws(()=>filtered.get(id),/Unknown skill/);
  await assert.rejects(filtered.read(id,'SKILL.md'),/Unknown skill/);
  const enabled=create([]);
  await enabled.restore();
  assert.equal((await enabled.refresh()).unchanged,2);
  assert.deepEqual(enabled.search(),original.search());
  assert.ok(!f.calls.some(c=>c.path.includes('/git/')));
});

test('a broken starred page does not prevent explicit updates, and listing failures preserve old stars', async () => {
  const f = fixture();
  f.pages([row('acme/first-skills')]);
  f.repo('acme/first-skills', [['SKILL.md',manifest('first')]]);
  const c=f.catalog({}, [{id:'healthy',repo:'acme/manual'}]);
  assert.equal((await c.refresh()).failed,1);
  f.repo('acme/manual',[['SKILL.md',manifest('second')]]);
  f.pages([], []);
  f.reply(route(2), {message:'failed'}, {status:503});
  const result = await c.refresh();
  assert.equal(result.status, 'partial');
  assert.equal(result.updated, 1);
  assert.equal(result.stale, 1);
  assert.deepEqual(c.search().items.map(s => s.name).sort(), ['first','second']);
});

test('unchanged starred candidates skip recursive trees even when no manifest qualified', async () => {
  const f=fixture();
  f.pages([row('acme/bundled-skills'),row('acme/team-skills')]);
  f.repo('acme/bundled-skills',[['README.md','no skills here']]);
  f.repo('acme/team-skills',[['skills/notes/SKILL.md',manifest('notes')]]);
  const catalog=f.catalog();
  await catalog.refresh();
  f.calls.length=0;
  const result=await catalog.refresh();
  assert.equal(result.unchanged,1);
  assert.equal(f.calls.length,4);
  assert.ok(f.calls.some(c=>c.path==='/repos/acme/team-skills'));
  assert.ok(!f.calls.some(c=>c.path.includes('/git/')));
});

test('starred disk restore preserves asset provenance and drops newly private repos on refresh', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-stars-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture();
  const repo='acme/team-skills';
  f.pages([row(repo)]);
  const commit=f.repo(repo,[
    ['skills/notes/SKILL.md',manifest('notes')],
    ['skills/notes/templates/layout.md','layout'],
    ['SKILL.md',''],
  ]);
  const create=()=>f.catalog({}, [], 'fixture-token', {cache:{directory}});
  const first=create();
  await first.refresh();
  const {id}=first.search().items[0];
  const warm=create();
  f.calls.length=0;
  assert.equal(await warm.restore(),undefined);
  assert.deepEqual(warm.search().items,[]);
  assert.equal(f.calls.length,0);
  const report=await warm.refresh();
  assert.equal(report.unchanged,1);
  assert.equal(report.manifestWarnings[0].reasons.empty,1);
  assert.ok(!f.calls.some(c=>c.path.includes('/git/')));
  f.calls.length=0;
  const read=await warm.read(id,'templates/layout.md');
  assert.equal(read.text,'layout');
  assert.equal(read.source.commit,commit);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].authorization,'Bearer fixture-token');
  f.pages([row(repo,{visibility:'private',private:true})]);
  assert.equal((await warm.refresh()).skills,0);
  assert.equal(await create().restore(),undefined);
});

test('mixed-case me always selects the authenticated account and requires its token', async () => {
  const f=fixture();
  f.reply(route(1).replace('/users/example-user/', '/user/'), []);
  for (const user of ['Me','mE','ME']) {
    assert.throws(()=>f.catalog({user},[],''),/GITHUB_TOKEN/);
    assert.equal((await f.catalog({user}).refresh()).status,'ok');
  }
  assert.ok(f.calls.every(c=>c.path.startsWith('/user/starred?')));
});

test('a public listing cannot authorize a newly private or unverifiable starred revision', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-visibility-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture();
  const repo='acme/changing-skills';
  f.pages([row(repo)]);
  f.repo(repo,[['SKILL.md',manifest('secret')]]);
  f.repo('acme/manual',[['SKILL.md',manifest('manual')]]);
  const create=()=>f.catalog({}, [{id:'manual',repo:'acme/manual'}], 'fixture-token', {cache:{directory}});
  const c=create();
  for(const [body,options,reason] of [
    [row(repo,{private:true,visibility:'private'}),{},'not_public'],
    [{},{status:503},'http_503'],
    [{},{},'invalid_or_unavailable'],
  ]) {
    f.reply('/repos/'+repo,body,options);
    const report=await c.refresh();
    assert.equal(report.errors[0].reason,reason);
    assert.equal(report.failed,1);
    assert.equal(c.search({query:'secret'}).items.length,0);
    assert.deepEqual(await readdir(join(directory,'snapshots-v1')),['snapshot-manual.json']);
  }
  const probe=f.calls.findIndex(c=>c.path==='/repos/'+repo);
  assert.ok(f.calls.slice(0,probe).some(c=>c.path.startsWith('/repos/'+repo+'/git/blobs/')));
});

test('failed manual reads and listing leave pending stars recoverable on retry and restart', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-pending-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture(), repo='acme/demo-skills';
  const create=()=>f.catalog({}, [{id:'manual',repo:'acme/manual'}], 'fixture-token', {cache:{directory}});
  f.pages([row(repo)]);
  f.repo(repo,[['SKILL.md',manifest('demo')]]);
  assert.equal((await create().refresh()).skills,1);
  const warm=create();
  await warm.restore();
  f.calls.length=0;
  for (const status of [401,503]) {
    f.reply(route(1),{},{status});
    await assert.rejects(warm.refresh(),err=>err.summary.status==='failed');
    assert.deepEqual(warm.search().items,[]);
  }
  const restarted=create();
  await restarted.restore();
  f.pages([row(repo)]);
  for (const c of [warm,restarted]) {
    assert.equal((await c.refresh()).unchanged,1);
    assert.equal(c.search().items[0].name,'demo');
  }
  assert.ok(!f.calls.some(c=>c.path.includes('/git/')));
});

test('a failed second page preserves public stars and withdraws confirmed private ones', async () => {
  const f=fixture();
  const first='acme/first-skills', second='acme/second-skills';
  f.pages([row(first),row(second)]);
  for (const repo of [first,second]) f.repo(repo,[['SKILL.md',manifest('notes')]]);
  const c=f.catalog();
  assert.equal((await c.refresh()).skills,2);
  f.pages([row(first,{private:true,visibility:'private'})],[]);
  f.reply(route(2),{},{status:503});
  const result=await c.refresh();
  assert.equal(result.status,'partial');
  assert.equal(result.stale,1);
  assert.deepEqual(c.search().items.map(s=>s.source.repo),[second]);
});

test('confirmed private stars are withdrawn independently of failed manual reads', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-private-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture(), repo='acme/demo-skills';
  const create=()=>f.catalog({}, [{id:'manual',repo:'acme/manual'}], 'fixture-token', {cache:{directory}});
  f.pages([row(repo)]);
  f.repo(repo,[['SKILL.md',manifest('demo')]]);
  f.repo('acme/manual',[['SKILL.md',manifest('manual')]]);
  const c=create();
  assert.equal((await c.refresh()).skills,2);
  f.reply('/repos/acme/manual/commits/HEAD',{},{status:404});
  f.pages([row(repo,{private:true,visibility:'private'})]);
  await assert.rejects(c.refresh(),err=>err.summary.status==='failed' && err.summary.skills===1);
  assert.deepEqual(c.search().items.map(x=>x.id),['manual/manual']);
  assert.deepEqual(await readdir(join(directory,'snapshots-v1')),['snapshot-manual.json']);
  const restarted=create();
  await restarted.restore();
  assert.deepEqual(restarted.search(),c.search());
});

test('cached stars stay hidden on cold start until listing and visibility both succeed', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-eligibility-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture();
  const repo='acme/demo-skills';
  const create=()=>f.catalog({}, [], 'fixture-token', {cache:{directory}});
  f.pages([row(repo)]);
  f.repo(repo,[['SKILL.md',manifest('demo')]]);
  await create().refresh();
  for (const routePath of [route(1),'/repos/'+repo]) {
    const warm=create();
    await warm.restore();
    assert.deepEqual(warm.search().items,[]);
    f.reply(routePath,{},{status:503});
    await assert.rejects(warm.refresh(), err=>err.summary.errors[0].reason==='http_503');
    assert.deepEqual(warm.search().items,[]);
    f.pages([row(repo)]);
    f.reply('/repos/'+repo,row(repo));
  }
  const recovered=create();
  await recovered.restore();
  assert.equal((await recovered.refresh()).unchanged,1);
  const hidden=create();
  await hidden.restore();
  f.reply('/repos/'+repo,row(repo,{private:true,visibility:'private'}));
  await assert.rejects(hidden.refresh(),err=>err.summary.errors[0].reason==='not_public');
  assert.deepEqual(hidden.search().items,[]);
  f.reply('/repos/'+repo,row(repo));
  const fresh=create();
  await fresh.restore();
  assert.equal((await fresh.refresh()).updated,1);
  f.pages([]);
  const unstarred=create();
  await unstarred.restore();
  assert.equal((await unstarred.refresh()).skills,0);
  assert.deepEqual(unstarred.search().items,[]);
});

test('a visibility change revokes an unchanged authenticated star despite a stale listing', async () => {
  const f=fixture();
  const repo='acme/unchanged-skills';
  f.pages([row(repo)]);
  f.repo(repo,[['SKILL.md',manifest('notes')]]);
  const c=f.catalog();
  assert.equal((await c.refresh()).skills,1);
  f.calls.length=0;
  f.reply('/repos/'+repo,row(repo,{private:true,visibility:'private'}));
  await assert.rejects(c.refresh(),err=>err.summary.errors[0].reason==='not_public');
  assert.ok(!f.calls.some(call=>call.path.includes('/git/')));
  assert.deepEqual(c.search().items,[]);
});

test('verified cached stars are readable before commit lookup finishes', async t => {
  const directory=await mkdtemp(join(tmpdir(),'skills-warm-stars-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const f=fixture();
  const repo='acme/warm-skills';
  const create=()=>f.catalog({}, [], 'fixture-token', {cache:{directory}});
  f.pages([row(repo)]);
  const sha=f.repo(repo,[['SKILL.md',manifest('notes')]]);
  await create().refresh();
  const warm=create();
  await warm.restore();
  const started=Promise.withResolvers(), resume=Promise.withResolvers();
  f.reply('/repos/'+repo+'/commits/HEAD',async () => {
    started.resolve();
    await resume.promise;
    return Response.json({}, {status:503});
  });
  const refresh=warm.refresh();
  await Promise.race([started.promise,refresh]);
  try {
    assert.ok(warm.hasSnapshot);
    assert.equal(warm.search().items[0].source.commit,sha);
  } finally { resume.resolve(); }
  assert.equal((await refresh).stale,1);
});

test('manual and starred discovery expose the same skills and assets in mixed layouts', async () => {
  const f=fixture(), repo='example/collection';
  const layouts=['.agents/skills/clone','.claude/skills/notes','plugins/demo/skills/playground',
    'skills/.experimental/trial','skills/regular','toplevel','nested/arbitrary/other'];
  f.pages([row(repo)]);
  f.repo(repo,[
    ['SKILL.md',''], ['broken/SKILL.md','bad yaml'], ['big/SKILL.md','x'.repeat(100000)],
    ['binary/SKILL.md',Buffer.from([255])], ['src/app.js','ignored'], ['package.json','{}'],
    ...layouts.map(dir=>[dir+'/SKILL.md',manifest(dir.split('/').at(-1))]),
    ['plugins/demo/skills/playground/templates/design.md','read me'],
    ['skills/regular/schema.example.json','{}'], ['skills/regular/agents/openai.yaml','key: value'],
  ]);
  const manual=f.catalog({},[{id:'manual',repo}]), starred=f.catalog();
  const collect=async catalog=>{
    const report=await catalog.refresh();
    assert.equal(report.status,'ok');
    assert.equal(report.skills,layouts.length);
    assert.equal(report.skippedManifests,4);
    assert.deepEqual(report.manifestWarnings,[{repo,skipped:4,reasons:{empty:1,oversized:1,invalid:2,duplicate:0}}]);
    const results=[];
    for(const item of catalog.search().items) {
      const {source,assets}=catalog.get(item.id);
      results.push([source,assets]);
      if(item.name==='playground')
        assert.equal((await catalog.read(item.id,'templates/design.md')).text,'read me');
      if(item.name==='regular')
        assert.deepEqual(assets.map(a=>a.path),['agents/openai.yaml','schema.example.json']);
    }
    return results;
  };
  assert.deepEqual(await collect(manual),await collect(starred));
});

test('limited probes advance across stars, reuse negative results, and recheck changes', async () => {
  const f=fixture();
  const first='acme/one',second='acme/two',third='acme/three';
  const metadata={default_branch:'main',pushed_at:'2026-01-01T00:00:00Z'};
  const rows=[first,second,third].map(repo=>row(repo,metadata));
  f.pages(rows);
  f.repo(first,[]);
  f.repo(second,[['skills/notes/SKILL.md',manifest('notes')]]);
  f.repo(third,[]);
  const c=f.catalog({maxProbes:1});
  assert.equal((await c.refresh()).skills,0);
  assert.equal((await c.refresh()).skills,1);
  const thirdScan=await c.refresh();
  assert.equal(thirdScan.starred.probes,1);
  assert.equal(thirdScan.starred.cachedEmpty,1);
  assert.equal(thirdScan.starred.inspectionLimitReached,false);
  f.calls.length=0;
  const warm=await c.refresh();
  assert.equal(warm.starred.cachedEmpty,2);
  assert.equal(warm.starred.probes,0);
  assert.deepEqual(f.calls.map(c=>c.path),[route(1),'/repos/acme/two/commits/HEAD','/repos/acme/two']);
  for(const change of [{default_branch:'new'},{pushed_at:'2026-02-01T00:00:00Z'}]) {
    Object.assign(rows[0],change);
    assert.equal((await c.refresh()).starred.probes,1);
  }
  f.pages([rows[1]]);
  await c.refresh();
  f.pages(rows);
  assert.equal((await c.refresh()).starred.cachedEmpty,0);
});

test('a zero probe budget still scans likely repositories and a failed probe cannot block others',async()=>{
  const f=fixture();
  f.pages([row('acme/broken'),row('acme/unlabelled'),row('acme/claude-plugins-official')]);
  f.repo('acme/claude-plugins-official',[['plugins/demo/skills/hinted/SKILL.md',manifest('hinted')]]);
  f.repo('acme/unlabelled',[['SKILL.md',manifest('found')]]);
  assert.equal((await f.catalog({maxProbes:0}).refresh()).skills,1);
  assert.ok(!f.calls.some(c=>c.path.includes('broken')||c.path.includes('unlabelled')));
  const c=f.catalog({maxProbes:1});
  assert.equal((await c.refresh()).failed,1);
  assert.equal((await c.refresh()).skills,2);
});

test('stale negative results expire even without a reported push',()=>{
  const repo='acme/example',stamp='same';
  const empty={checkedAt:Date.now()-24*60*60*1000};
  const history=new Map([[repo,{stamp,empty}]]);
  const candidate={repo,stamp,hinted:false};
  const plan=planInspections([candidate],new Set(),history,1);
  assert.deepEqual(plan.queue,[candidate]);
  assert.equal(plan.cachedEmpty,0);
});

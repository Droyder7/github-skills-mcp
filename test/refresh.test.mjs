import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog } from '../src/catalog.mjs';
import { collection } from './scale-fixture.mjs';

const failure = status => () => Response.json({ message:'upstream detail' }, { status });
async function cacheDir(t) {
  const directory = await mkdtemp(join(tmpdir(),'skills-integration-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  return directory;
}

test('256 repositories, no redundant tree reads, one failure does not block healthy updates', async () => {
  const {sources,fetchImpl,calls,failures,revisions}=collection(257);
  assert.throws(() => new Catalog({sources}), /256/);
  sources.pop();
  const catalog=new Catalog({sources},{fetchImpl,token:''});
  const first=await catalog.refresh();
  assert.equal(first.skills,256);
  assert.equal(first.sources,256);
  calls.length=0;
  assert.equal((await catalog.refresh()).unchanged,256);
  assert.equal(calls.length,256);
  failures.set(sources[0].repo,failure(503));
  failures.set(sources[1].repo,failure(403));
  revisions.set(sources[255].repo,2);
  const refresh=catalog.refresh();
  assert.equal(refresh,catalog.refresh());
  assert.equal(catalog.get('demo-255/guide-0').description,'example/skills-255-1');
  const result=await refresh;
  assert.equal(result.status,'partial');
  assert.equal(result.updated,1);
  assert.equal(result.unchanged,253);
  assert.equal(result.stale,1);
  assert.equal(result.failed,1);
  assert.equal(catalog.get('demo-0/guide-0').description,'example/skills-0-1');
  assert.throws(()=>catalog.get('demo-1/guide-0'));
  assert.equal(catalog.get('demo-255/guide-0').description,'example/skills-255-2');
  assert.ok(!JSON.stringify(result).includes('upstream detail'));
});

test('rate limit retains snapshots and blocks new network requests during cooldown',async () => {
  const {sources,fetchImpl,calls,failures}=collection(10);
  const catalog=new Catalog({sources},{fetchImpl,token:''});
  await catalog.refresh();
  failures.set(sources[0].repo,()=>Response.json({}, {status:429,headers:{'Retry-After':'60'}}));
  const partial=await catalog.refresh();
  assert.equal(partial.skills,10);
  assert.ok(partial.errors[0].retryAt>Date.now());
  const n=calls.length;
  const cooldown=await catalog.refresh();
  assert.equal(cooldown.stale,10);
  assert.equal(calls.length,n);
});

test('disk warm start works before refresh, validates identity and policy, and excludes private snapshots',async t => {
  const {sources,fetchImpl,privateRepos,failures,calls}=collection(2,2);
  privateRepos.add(sources[1].repo);
  const directory=await cacheDir(t);
  const config={sources,cache:{directory},disabledSkills:['demo-0/guide-1']};
  const options={fetchImpl,token:'private-fixture-token'};
  const original=new Catalog(config,options);
  assert.equal((await original.refresh()).skills,3);
  const files=await readdir(directory,{recursive:true});
  const snapshots=files.filter(f=>f.endsWith('.json'));
  assert.equal(snapshots.length,1);
  const path=join(directory,snapshots[0]);
  const text=await readFile(path,'utf8');
  assert.doesNotMatch(text,/private-fixture-token|example\/skills-1/);
  const warm=new Catalog(config,options);
  calls.length=0;
  assert.equal((await warm.restore()).skills,1);
  assert.deepEqual(warm.get('demo-0/guide-0'), original.get('demo-0/guide-0'));
  assert.throws(()=>warm.get('demo-0/guide-1'));
  assert.throws(()=>warm.get('demo-1/guide-0'));
  assert.equal(calls.length,0);
  assert.equal(await new Catalog({...config,disabledSkills:[]},options).restore(),undefined);
  assert.equal(await new Catalog(config,{...options,token:'changed'}).restore(),undefined);
  const refresh=await warm.refresh();
  assert.equal(refresh.unchanged,1);
  assert.equal(refresh.updated,1);
  assert.ok(!calls.some(c=>c.includes('/skills-0/git/')));
  const corrupt=JSON.parse(text);
  corrupt.snapshot.records[0].body='corrupted';
  await writeFile(path,JSON.stringify(corrupt));
  assert.equal(await new Catalog(config,options).restore(),undefined);
  await warm.refresh();
  failures.set(sources[0].repo,failure(404));
  assert.equal((await warm.refresh()).failed,1);
  assert.throws(()=>warm.get('demo-0/guide-0'));
  assert.equal(await new Catalog(config,options).restore(),undefined);
});

test('disk failures are reported without losing the available catalog', async t => {
  const {sources,fetchImpl}=collection(1);
  const file=join(await cacheDir(t),'not-a-directory');
  await writeFile(file,'do not overwrite');
  const c=new Catalog({sources,cache:{directory:file}},{fetchImpl,token:''});
  const result=await c.refresh();
  assert.equal(result.status,'partial');
  assert.equal(result.errors[0].reason,'cache_write_failed');
  assert.equal(c.search().items.length,1);
  assert.equal(await readFile(file,'utf8'),'do not overwrite');
});

test('a bad credential never falls back to anonymous reads or a revoked warm snapshot',async t => {
  const {sources,fetchImpl,failures,calls}=collection(1);
  const config={sources,cache:{directory:await cacheDir(t)}};
  const options={fetchImpl,token:'fixture'};
  const c=new Catalog(config,options);
  await c.refresh();
  failures.set(sources[0].repo,failure(401));
  calls.length=0;
  await assert.rejects(c.refresh(), err=>err.summary.status==='failed' && err.summary.errors[0].reason==='http_401');
  assert.equal(calls.length,1);
  assert.equal(c.search().items.length,0);
  assert.equal(await new Catalog(config,options).restore(),undefined);
});

test('the 5,000 skill cap is enforced before out-of-budget blob downloads',async () => {
  const {sources,fetchImpl,calls}=collection(6,1000);
  const catalog=new Catalog({sources},{fetchImpl,token:''});
  const result=await catalog.refresh();
  assert.equal(result.skills,5000);
  assert.equal(result.sources,5);
  assert.equal(result.failed,1);
  assert.equal(result.errors[0].reason,'catalog_limit');
  assert.ok(!calls.some(c=>c.startsWith('/repos/example/skills-5/git/blobs/')));
});

test('source path typos and misspelled filters fail closed', () => {
  const source={id:'docs',repo:'example/docs'};
  assert.throws(()=>new Catalog({sources:[{...source,path:['safe']}]}),/source setting/);
  assert.throws(()=>new Catalog({sources:[{...source,paths:null}]}),/source paths/);
  assert.throws(()=>new Catalog({sources:[source],disabledSkill:['docs/private']}),/catalog setting/);
});

test('a failed visibility check keeps only the previously verified disk revision and its timestamp',async t => {
  const {sources,fetchImpl,revisions,privateRepos}=collection(1);
  const directory=await cacheDir(t);
  let unavailable=false;
  const config={sources,cache:{directory}};
  const options={token:'fixture',fetchImpl:async url=>{
    if (unavailable && new URL(url).pathname==='/repos/'+sources[0].repo) return failure(503)();
    return fetchImpl(url);
  }};
  const c=new Catalog(config,options);
  await c.refresh();
  const path=join(directory,'snapshots-v1','snapshot-demo-0.json');
  const original=await readFile(path,'utf8');
  unavailable=true;
  for (const revision of [1,2]) {
    revisions.set(sources[0].repo,revision);
    const report=await c.refresh();
    assert.equal(report.errors[0].reason,'cache_visibility_unknown');
    assert.equal(await readFile(path,'utf8'),original);
  }
  assert.equal(c.get('demo-0/guide-0').description,'example/skills-0-2');
  const warm=new Catalog(config,options);
  await warm.restore();
  assert.equal(warm.get('demo-0/guide-0').description,'example/skills-0-1');
  unavailable=false;
  privateRepos.add(sources[0].repo);
  await c.refresh();
  assert.equal(await new Catalog(config,options).restore(),undefined);
});

test('growth at capacity cannot evict a failing repository in either source order',async () => {
  for (const reverse of [false,true]) {
    const stable=collection(2,2500);
    const growing=collection(1,3000);
    const [a,b]=stable.sources;
    growing.revisions.set(a.repo,2);
    let changed=false;
    const fetchImpl=url=>changed && new URL(url).pathname.startsWith('/repos/'+a.repo+'/')
      ? growing.fetchImpl(url) : stable.fetchImpl(url);
    const c=new Catalog({sources:reverse?[b,a]:[a,b]},{fetchImpl,token:''});
    assert.equal((await c.refresh()).skills,5000);
    changed=true;
    stable.failures.set(b.repo,failure(503));
    const report=await c.refresh();
    assert.equal(report.stale,2);
    assert.equal(report.failed,0);
    assert.equal(report.skills,5000);
    assert.deepEqual(report.errors.map(e=>e.reason).sort(),['catalog_limit','http_503']);
    assert.equal(c.get('demo-1/guide-2499').description,'example/skills-1-1');
    assert.equal(c.get('demo-0/guide-2499').description,'example/skills-0-1');
    assert.ok(!growing.calls.some(c=>c.includes('/blobs/')));
  }
});

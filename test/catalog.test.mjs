import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Catalog } from '../src/catalog.mjs';

// Deterministic HTTP double: no credentials, clone, network, or process execution.
function fixture() {
  const responses = new Map();
  const calls = [];
  const base = '/repos/example/handbook';
  const ref = 'main';
  const manifest = (name, description, body) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;
  const intro = 'ONLY_IN_SKILL_BODY: export the notes.';
  const refText = 'ONLY_IN_REFERENCE: café ☕\n';
  const safeBlob = (path, value) => {
    const bytes = Buffer.from(value, 'utf8');
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    responses.set(`${base}/git/blobs/${sha}`, {
      sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64'),
    });
    return { path, sha, size: bytes.length, mode:'100644', type:'blob' };
  };
  const entries = [
    safeBlob('skills/notes/SKILL.md', manifest('notes','Format meeting minutes',intro)),
    safeBlob('skills/notes/references/layout.md', refText),
    safeBlob('skills/summarize/SKILL.md', manifest('summarize','Summarize articles','ONLY_IN_OTHER_SKILL: compare claims.')),
    safeBlob('not-imported/extra/SKILL.md', manifest('extra','A disabled skill','OUTSIDE_SOURCE_PATH')),
  ];
  const setSnapshot = (revision, tree, nextEntries, truncated = false) => {
    responses.set(`${base}/commits/${ref}`, {sha:revision,commit:{tree:{sha:tree}}});
    responses.set(`${base}/git/trees/${tree}?recursive=1`, {sha:tree,truncated,tree:nextEntries});
  };
  const revision = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  setSnapshot(revision, tree, entries);
  const fetchImpl = async (request, init) => {
    const url = new URL(typeof request === 'string' || request instanceof URL ? request : request.url);
    const route = url.pathname + url.search;
    calls.push({url:url.href,route,method:init?.method ?? request?.method ?? 'GET'});
    assert.equal(url.origin, 'https://api.github.com');
    return Response.json(responses.get(route) ?? {message:'not part of fixture'}, {
      status:responses.has(route) ? 200 : 404,
    });
  };
  const config = {sources:[{id:'demo',repo:'example/handbook',ref,paths:['skills']}]};
  return {
    catalog:new Catalog(config,{fetchImpl,token:''}),
    config,fetchImpl,calls,responses,base,revision,tree,entries,safeBlob,setSnapshot,intro,refText,
  };
}

test('discovery is metadata only, searches descriptions, and honors source roots', async () => {
  const {catalog,revision,intro,refText} = fixture();
  await catalog.refresh();
  const page = await catalog.search();
  assert.deepEqual(page.items.map(x=>x.id).sort(), ['demo/notes','demo/summarize']);
  const notes = (await catalog.search({query:'minutes'})).items;
  assert.deepEqual(notes.map(x=>x.id), ['demo/notes']);
  assert.equal(notes[0].source.repo, 'example/handbook');
  assert.equal(notes[0].source.commit, revision);
  assert.ok(!JSON.stringify(page).includes(intro));
  assert.ok(!JSON.stringify(page).includes(refText));
  assert.ok(!JSON.stringify(page).includes('layout.md'));
  assert.deepEqual((await catalog.search({query:'missing-unique-term'})).items, []);
});

test('opaque search pagination advances without duplicates and bounds page size', async () => {
  const {catalog} = fixture();
  await catalog.refresh();
  const first = await catalog.search({limit:1});
  assert.equal(first.items.length,1);
  assert.equal(typeof first.nextCursor,'string');
  const second = await catalog.search({limit:1,cursor:first.nextCursor});
  assert.equal(second.items.length,1);
  assert.notEqual(second.items[0].id,first.items[0].id);
  assert.ok(!second.nextCursor);
  await assert.rejects(async () => catalog.search({limit:0}));
  await assert.rejects(async () => catalog.search({limit:51}));
});

test('asset bytes are fetched only on selection, and returned with exact pinned provenance', async () => {
  const {catalog,calls,base,entries,revision,intro,refText} = fixture();
  const assetRoute = `${base}/git/blobs/${entries[1].sha}`;
  await catalog.refresh();
  const skill = await catalog.get('demo/notes');
  assert.ok(skill.assets.map(x=>x.path).includes('references/layout.md'));
  const instructions = await catalog.read('demo/notes','SKILL.md');
  assert.ok(instructions.text.includes(intro));
  assert.equal(calls.filter(x=>x.route===assetRoute).length,0);
  const ref = await catalog.read('demo/notes','references/layout.md');
  assert.equal(ref.text,refText);
  assert.equal(ref.path,'references/layout.md');
  assert.equal(ref.source.commit,revision);
  assert.equal(calls.filter(x=>x.route===assetRoute).length,1);
  await catalog.read('demo/notes','references/layout.md');
  assert.equal(calls.filter(x=>x.route===assetRoute).length,1);
  assert.ok(calls.every(x=>x.method==='GET'));
});

test('files outside the selected skill or absent from its manifest are not fetched', async () => {
  const {catalog,calls} = fixture();
  await catalog.refresh();
  const n=calls.length;
  await assert.rejects(async()=>catalog.read('demo/summarize','references/layout.md'));
  await assert.rejects(async()=>catalog.read('demo/notes','references/missing.md'));
  await assert.rejects(async()=>catalog.get('demo/missing'));
  assert.equal(calls.length,n);
});

test('failed refresh keeps the last complete snapshot; a later refresh can replace it', async () => {
  const {catalog,entries,revision,setSnapshot,safeBlob} = fixture();
  await catalog.refresh();
  const v2='c'.repeat(40), tree2='d'.repeat(40);
  setSnapshot(v2,tree2,[],true);
  const summary=await catalog.refresh();
  assert.equal(summary.status,'partial');
  assert.equal(summary.stale,1);
  assert.equal((await catalog.get('demo/notes')).source.commit,revision);
  const replacement=safeBlob('skills/notes/references/layout.md','new template\n');
  setSnapshot(v2,tree2,entries.map(x=>x.path===replacement.path?replacement:x));
  assert.notEqual((await catalog.read('demo/notes','references/layout.md')).text,'new template\n');
  await catalog.refresh();
  const current=await catalog.read('demo/notes','references/layout.md');
  assert.equal(current.source.commit,v2);
  assert.equal(current.text,'new template\n');
});

test('Git blob integrity is checked before a selected file reaches the client', async () => {
  const {catalog,base,entries,responses} = fixture();
  await catalog.refresh();
  const route=`${base}/git/blobs/${entries[1].sha}`;
  const record=responses.get(route);
  const other=Buffer.alloc(record.size,'X');
  responses.set(route,{...record,content:other.toString('base64')});
  await assert.rejects(async()=>catalog.read('demo/notes','references/layout.md'));
});

test('a skill cannot inherit files belonging to a separately indexed nested skill', async () => {
  const {catalog,revision,tree,entries,setSnapshot,safeBlob}=fixture();
  const nested=safeBlob('skills/notes/references/child/SKILL.md','---\nname: child\ndescription: Reference-only child\n---\nChild body\n');
  const privateToChild=safeBlob('skills/notes/references/child/assets/only.txt','child only\n');
  setSnapshot(revision,tree,[...entries,nested,privateToChild]);
  await catalog.refresh();
  const parentFiles=(await catalog.get('demo/notes')).assets.map(x=>x.path);
  assert.ok(!parentFiles.includes('references/child/assets/only.txt'));
  assert.equal((await catalog.read('demo/child','assets/only.txt')).text,'child only\n');
});

test('script resources are inert text and non-file Git tree entries are not exposed',async()=>{
  const {catalog,revision,tree,entries,setSnapshot,safeBlob}=fixture();
  const script=safeBlob('skills/notes/scripts/example.js','// Example source for reading only.\n');
  const symlink={...safeBlob('skills/notes/references/link.md','layout.md'),mode:'120000'};
  setSnapshot(revision,tree,[...entries,script,symlink]);
  await catalog.refresh();
  assert.deepEqual((await catalog.get('demo/notes')).assets.map(a=>a.path).sort(),['references/layout.md','scripts/example.js']);
  assert.equal((await catalog.read('demo/notes','scripts/example.js')).text,'// Example source for reading only.\n');
});

test('a duplicate cannot take over an existing skill ID or block valid updates',async()=>{
  const {catalog,entries,setSnapshot,safeBlob}=fixture();
  await catalog.refresh();
  const duplicate=safeBlob('skills/another/notes/SKILL.md','---\nname: notes\ndescription: Another definition\n---\ncontent\n');
  setSnapshot('e'.repeat(40),'f'.repeat(40),[...entries,duplicate]);
  const summary=await catalog.refresh();
  assert.equal(summary.status,'ok');
  assert.equal(summary.skippedManifests,1);
  assert.equal(catalog.get('demo/notes').source.path,'skills/notes/SKILL.md');
  assert.equal(catalog.get('demo/summarize').source.commit,'e'.repeat(40));
});

test('a cursor belongs to one query and one catalog snapshot',async()=>{
  const {catalog,entries,setSnapshot}=fixture();
  await catalog.refresh();
  const page=await catalog.search({limit:1});
  assert.ok(page.nextCursor);
  await assert.rejects(async()=>catalog.search({query:'notes',limit:1,cursor:page.nextCursor}));
  setSnapshot('c'.repeat(40),'d'.repeat(40),entries);
  await catalog.refresh();
  await assert.rejects(async()=>catalog.search({limit:1,cursor:page.nextCursor}));
});

test('commit and tree reuse skip tree and blob calls, update provenance and invalidate old cursors', async () => {
  const { catalog, calls, setSnapshot, entries, tree, revision, safeBlob } = fixture();
  await catalog.refresh();
  const page = catalog.search({limit:1});
  calls.length = 0;
  assert.equal((await catalog.refresh()).unchanged, 1);
  assert.ok(catalog.search({cursor:page.nextCursor}).items.length);
  const next = 'c'.repeat(40);
  setSnapshot(next, tree, entries);
  assert.equal((await catalog.refresh()).updated, 1);
  assert.deepEqual(calls.map(x => x.route), Array(2).fill('/repos/example/handbook/commits/main'));
  assert.equal(catalog.get('demo/notes').source.commit,next);
  assert.equal((await catalog.read('demo/notes','references/layout.md')).source.commit,next);
  assert.throws(() => catalog.search({cursor:page.nextCursor}), /stale cursor/);
  const replacement = safeBlob('skills/notes/SKILL.md','---\nname: notes\ndescription: New description\n---\nchanged');
  calls.length = 0;
  setSnapshot('e'.repeat(40), 'f'.repeat(40), [replacement, ...entries.slice(1)]);
  await catalog.refresh();
  assert.equal(calls.filter(c=>c.route.includes('/blobs/')).length, 1);
  assert.equal(catalog.get('demo/notes').description,'New description');
  assert.notEqual(catalog.get('demo/notes').source.commit,revision);
});

test('disabled skills are unavailable through discovery, direct reads and asset reads', async () => {
  const {config, fetchImpl, calls}=fixture();
  for (const invalid of ['demo/notes', ['two words'], ['*/*'], [null], ['demo/../notes'],
    ['demo//notes'], ['team/repo/notes/asset'], ['team/repo/*'], ['demo/']])
    assert.throws(() => new Catalog({...config,disabledSkills:invalid}),/disabledSkills/);
  const c=new Catalog({...config,disabledSkills:['demo/notes','demo/nonexistent']},{fetchImpl,token:''});
  const summary=await c.refresh();
  assert.equal(summary.disabledSkills,1);
  assert.deepEqual(summary.unmatchedDisabledSkills,['demo/nonexistent']);
  assert.deepEqual(c.search().items.map(s=>s.id), ['demo/summarize']);
  const n=calls.length;
  assert.throws(()=>c.get('demo/notes'),/Unknown skill/);
  for(const path of ['SKILL.md','references/layout.md']) await assert.rejects(c.read('demo/notes',path),/Unknown skill/);
  assert.equal(calls.length,n);
});

test('root and custom assets respect hidden paths, extensions, limits and all nested skill boundaries',async()=>{
  const {catalog,revision,tree,entries,setSnapshot,safeBlob}=fixture();
  const file=(path,body='text')=>safeBlob('skills/notes/'+path,body);
  setSnapshot(revision,tree,[...entries,file('eval.md'),file('templates/html/page.html'),
    file('.hidden.md'),file('dir/.secret/info.md'),file('malware.exe'),file('large.txt','x'.repeat(131073)),
    file('invalid/SKILL.md','bad'),file('invalid/data.md'),
    file('empty/SKILL.md',''),file('empty/child.md'),
    file('huge/SKILL.md','x'.repeat(100000)),file('huge/child.md'),
    {...file('linked/SKILL.md'),mode:'120000'},file('linked/child.md'),
    file('child/SKILL.md','---\nname: child\ndescription: child skill\n---\n'),file('child/sample.md')]);
  assert.equal((await catalog.refresh()).skippedManifests,3);
  assert.deepEqual(catalog.get('demo/notes').assets.map(a=>a.path),
    ['eval.md','references/layout.md','templates/html/page.html']);
  assert.equal((await catalog.read('demo/child','sample.md')).text,'text');
  await assert.rejects(catalog.read('demo/notes','child/sample.md'));
});

test('all malformed replacements preserve the last good snapshot but a real deletion clears it', async()=>{
  const {catalog,revision,setSnapshot,safeBlob}=fixture();
  await catalog.refresh();
  setSnapshot('c'.repeat(40),'d'.repeat(40),[safeBlob('skills/notes/SKILL.md','')]);
  const summary=await catalog.refresh();
  assert.equal(summary.errors[0].reason,'no_valid_manifests');
  assert.equal(summary.skippedManifests,1);
  assert.equal(catalog.get('demo/notes').source.commit,revision);
  setSnapshot('e'.repeat(40),'f'.repeat(40),[]);
  assert.equal((await catalog.refresh()).skills,0);
});

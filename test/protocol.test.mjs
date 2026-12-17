import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.mjs';

// A read-only catalog spy isolates disclosure and API shape from GitHub parsing.
async function session(t) {
  const source={repo:'example/guides',commit:'a'.repeat(40),path:'skills/notes/SKILL.md'};
  const summary={id:'demo/notes',name:'notes',description:'Compose meeting minutes',source};
  const assets=[{path:'references/layout.md',size:32}];
  const calls=[];
  const notFound=()=>{throw new Error('Not found');};
  const catalog={
    search:({query='',limit=10,cursor}={})=>{
      calls.push({op:'search',query,limit,cursor});return {items:[{...summary}]};
    },
    get:(id)=>{
      calls.push({op:'get',id});if(id!==summary.id) notFound();
      return {...summary,assets};
    },
    read:async(id,path)=>{
      calls.push({op:'read',id,path});if(id!==summary.id)notFound();
      const text=path==='SKILL.md'?'# Notes\nINSTRUCTION_ONLY':path===assets[0].path?'ASSET_ONLY':null;
      if(text===null)notFound();
      return {path,text,source:{...source,path:`skills/notes/${path}`}};
    },
  };
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const server=createServer(catalog);
  const client=new Client({name:'verification-fixture',version:'1.0.0'});
  t.after(async()=>{await client.close();await server.close();});
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {client,calls,source};
}
const names=['get_skill','read_skill_asset','search_skills'];

test('MCP handshake exposes a constant, read-only tool surface', async t=>{
  const {client}=await session(t);
  const available=await client.listTools();
  assert.deepEqual(available.tools.map(x=>x.name).sort(),names);
  for(const tool of available.tools) assert.equal(tool.annotations?.readOnlyHint,true,tool.name);
});

test('MCP client progressively requests discovery, instructions, and one asset',async t=>{
  const {client,calls,source}=await session(t);
  const search=await client.callTool({name:'search_skills',arguments:{query:'minutes',limit:1}});
  assert.ok(!search.isError);
  assert.equal(search.structuredContent.items[0].id,'demo/notes');
  assert.ok(search.structuredContent.trust);
  assert.ok(search.content.some(x=>x.type==='text'));
  assert.ok(!JSON.stringify(search).includes('INSTRUCTION_ONLY'));
  assert.ok(!JSON.stringify(search).includes('layout.md'));
  assert.deepEqual(calls.map(x=>x.op),['search']);

  const skill=await client.callTool({name:'get_skill',arguments:{id:'demo/notes'}});
  assert.ok(!skill.isError);
  assert.ok(skill.structuredContent.instructions.includes('INSTRUCTION_ONLY'));
  assert.equal(skill.structuredContent.source.commit,source.commit);
  assert.ok(skill.structuredContent.assets.some(x=>x.path==='references/layout.md'));
  assert.ok(!JSON.stringify(skill).includes('ASSET_ONLY'));
  assert.ok(skill.structuredContent.trust);
  assert.deepEqual(calls.filter(c=>c.op==='read').map(c=>c.path),['SKILL.md']);

  const ref=await client.callTool({name:'read_skill_asset',arguments:{id:'demo/notes',path:'references/layout.md'}});
  assert.ok(!ref.isError);
  assert.equal(ref.structuredContent.text,'ASSET_ONLY');
  assert.ok(ref.structuredContent.trust);
  assert.deepEqual(calls.filter(c=>c.op==='read').map(c=>c.path),['SKILL.md','references/layout.md']);
});

test('tool failures and invalid inputs do not end the MCP session',async t=>{
  const {client}=await session(t);
  const missing=await client.callTool({name:'get_skill',arguments:{id:'demo/missing'}});
  assert.equal(missing.isError,true);
  // Protocol negotiation differs between SDK revisions: invalid arguments can be
  // returned as a tool error or rejected at the JSON-RPC validation layer.
  let invalid=false;
  try {invalid=(await client.callTool({name:'search_skills',arguments:{limit:-1}})).isError===true;}
  catch {invalid=true;}
  assert.equal(invalid,true);
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name).sort(),names);
});

test('paged instruction reads reconstruct the same file only at the selected revision',async t=>{
  const {client,source,calls}=await session(t);
  const args={id:'demo/notes',commit:source.commit,maxChars:7};
  let text='',offset=0;
  for(let i=0;i<10;i++) {
    const page=await client.callTool({name:'get_skill',arguments:{...args,offset}});
    assert.ok(!page.isError);
    text+=page.structuredContent.instructions;
    const next=page.structuredContent.nextOffset;
    if(next===undefined)break;
    assert.ok(next>offset);
    offset=next;
  }
  assert.equal(text,'# Notes\nINSTRUCTION_ONLY');
  const reads=calls.filter(c=>c.op==='read').length;
  const stale=await client.callTool({name:'get_skill',arguments:{...args,commit:'b'.repeat(40)}});
  assert.equal(stale.isError,true);
  assert.equal(calls.filter(c=>c.op==='read').length,reads);
});

test('read_skill_asset rejects an unlisted file before reading anything',async t=>{
  const {client,calls}=await session(t);
  const result=await client.callTool({name:'read_skill_asset',arguments:{id:'demo/notes',path:'references/unlisted.md'}});
  assert.equal(result.isError,true);
  assert.equal(calls.filter(c=>c.op==='read').length,0);
});

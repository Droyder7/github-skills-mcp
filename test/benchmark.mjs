import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog } from '../src/catalog.mjs';
import { collection } from './scale-fixture.mjs';

const {sources,fetchImpl,calls} = collection(100, 50, 4096);
const directory = await mkdtemp(join(tmpdir(),'skills-benchmark-'));
const create = () => new Catalog({sources,cache:{directory}}, {fetchImpl,token:''});
async function measure(operation, fn) {
  calls.length=0;
  const start=performance.now();
  const result=await fn();
  const ms=Math.round(performance.now()-start);
  assert.equal(result.skills,5000);
  console.log(JSON.stringify({operation,ms,requests:calls.length,skills:result.skills,
    rssMiB:Math.round(process.memoryUsage().rss / 1024 ** 2)}));
}
try {
  const initial=create();
  await measure('initial',()=>initial.refresh());
  assert.equal(calls.length,5200);
  await measure('unchanged',()=>initial.refresh());
  assert.equal(calls.length,100);
  const warm=create();
  await measure('restore',()=>warm.restore());
  assert.equal(calls.length,0);
} finally {
  await rm(directory,{recursive:true,force:true});
}

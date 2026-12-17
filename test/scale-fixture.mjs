import { createHash } from 'node:crypto';

const sha = text => createHash('sha1').update(text).digest('hex');

// Deterministic REST responses for multi-repository refresh tests and local benchmarks.
export function collection(count, skillsPerRepo = 1, bodyBytes = 0) {
  const sources = Array.from({length:count}, (_,i) => ({id:'demo-'+i,repo:'example/skills-'+i}));
  const calls = [], failures = new Map(), revisions = new Map(), privateRepos = new Set();
  const blobs = new Map();
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    const [, , owner, name, group, key] = path.split('/');
    const repo = owner + '/' + name;
    calls.push(path);
    if (failures.has(repo)) return failures.get(repo)();
    const rev = repo + '-' + (revisions.get(repo) ?? 1);
    if (!group) return Response.json({private:privateRepos.has(repo),visibility:privateRepos.has(repo)?'private':'public'});
    if (group === 'commits') return Response.json({sha:sha(rev),commit:{tree:{sha:sha('tree-'+rev)}}});
    if (key === 'trees') {
      const tree = Array.from({length:skillsPerRepo}, (_,i) => {
        const name = 'guide-' + i;
        const bytes = Buffer.from(`---\nname: ${name}\ndescription: ${rev}\n---\n` + 'x'.repeat(bodyBytes));
        const id = sha(`blob ${bytes.length}\0`+bytes);
        blobs.set(id,{sha:id,size:bytes.length,encoding:'base64',content:bytes.toString('base64')});
        return {sha:id,path:name+'/SKILL.md',mode:'100644',type:'blob',size:bytes.length};
      });
      return Response.json({tree,truncated:false,sha:sha('tree-'+rev)});
    }
    if (key === 'blobs' && blobs.has(path.split('/').at(-1))) return Response.json(blobs.get(path.split('/').at(-1)));
    throw new Error('Unexpected fixture route.');
  };
  return { sources, calls, failures, revisions, privateRepos, fetchImpl };
}

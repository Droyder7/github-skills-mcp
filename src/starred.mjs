import { createHash } from 'node:crypto';

export const MAX_SOURCES = 256;

export const repoName = (value) =>
  typeof value === 'string' &&
  value.length <= 150 &&
  /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d._-]{1,100}$/i.test(value) &&
  !['.', '..'].includes(value.split('/')[1]);

const topics = new Set([
  'agent-skills', 'agentskills', 'ai-skills', 'claude-skills',
  'codex-skills', 'llm-skills', 'claude-code-skills', 'opencode-skills',
]);

export function starredSettings(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['user', 'maxPages', 'maxRepos', 'exclude'].includes(key))) {
    throw new Error('Expected a starred configuration object.');
  }
  const { user = 'me', maxPages = 20, maxRepos = 64, exclude = [] } = value;
  if (typeof user !== 'string' || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(user) ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20 ||
      !Number.isInteger(maxRepos) || maxRepos < 1 || maxRepos > MAX_SOURCES ||
      !Array.isArray(exclude) || exclude.length > 1000 || !exclude.every(repoName)) {
    throw new Error('Invalid starred user, limits or exclusions.');
  }
  return { user: user.toLowerCase(), maxPages, maxRepos, exclude: new Set(exclude.map(repo => repo.toLowerCase())) };
}

function advertisesSkills(row) {
  const name = row.full_name.split('/')[1].toLowerCase();
  if (/(?:^|[-_.])skills?(?:$|[-_.])/.test(name)) return true;
  return Array.isArray(row.topics) &&
    row.topics.some(topic => typeof topic === 'string' && topics.has(topic.toLowerCase()));
}

export function autoSource(repo, ids) {
  const hash = createHash('sha256').update(repo.toLowerCase()).digest('hex');
  const title = repo.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/-$/, '');
  let id = `star-${title}-${hash.slice(0, 12)}`;
  // An explicitly configured id can be arbitrary and must always retain priority.
  if (ids.has(id)) id = `star-${hash.slice(0, 48)}`;
  if (ids.has(id)) throw new Error('Starred source ID clashes with a configured ID.');
  return { id, repo, ref: 'HEAD', roots: [''], auto: true };
}

export async function starredCandidates(config, explicit, request, privateRepos = new Set()) {
  const seen = new Set(explicit.map(source => source.repo.toLowerCase()));
  const candidates = [];
  let listed = 0, hasNext = false;
  const endpoint = config.user === 'me' ? '/user/starred' : `/users/${encodeURIComponent(config.user)}/starred`;
  for (let page = 1; page <= config.maxPages; page++) {
    const path = `${endpoint}?per_page=100&page=${page}&sort=created&direction=desc`;
    const result = await request(path);
    if (!Array.isArray(result.body) || result.body.length > 100) throw new Error('Invalid GitHub starred response.');
    hasNext = result.hasNext;
    listed += result.body.length;
    for (const row of result.body) {
      if (!repoName(row?.full_name)) continue;
      const key = row.full_name.toLowerCase();
      if (row.private === true || ['private', 'internal'].includes(row.visibility)) privateRepos.add(key);
      if (row.private !== false ||
          (row.visibility !== undefined && row.visibility !== 'public') ||
          row.archived !== false || row.fork !== false || row.disabled === true) continue;
      if (seen.has(key) || config.exclude.has(key) || !advertisesSkills(row)) continue;
      seen.add(key);
      candidates.push(row.full_name);
    }
    if (!hasNext) break;
  }
  return { candidates: candidates.filter(repo => !privateRepos.has(repo.toLowerCase())), listed, pageLimitReached: hasNext };
}

const slug = '[a-z0-9]+(?:-[a-z0-9]+)*';
const skillPath = new RegExp(`^(?:skills/(?:(?:\\.curated|\\.experimental)/)?)?${slug}/SKILL\\.md$`);

// A topic or a name alone is not enough. Ignore skills bundled below app paths
// and conservatively reject a conventional application scaffold even if it
// happens to have an ordinary skills/ directory.
export function dedicatedManifests(entries, files) {
  const roots = new Set(entries
    .filter(entry => typeof entry?.path === 'string' && !entry.path.includes('/'))
    .map(entry => entry.path));
  const appRoot = ['src', 'app', 'apps', 'packages'].some(name => roots.has(name));
  const appManifest = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'Gemfile', 'pubspec.yaml', 'composer.json'].some(name => roots.has(name));
  if (appRoot && appManifest) return [];
  return files.filter(file => file.path === 'SKILL.md' || skillPath.test(file.path));
}

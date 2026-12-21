// Stands in for the agent host: takes a job, plays the next part of a script.
// Usage: fake-agent.mjs <play.json> <directory for notes>
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [play, notes] = process.argv.slice(2);
const job = JSON.parse(readFileSync(0, 'utf8'));
// Known by a phrase of the prompt each of them gets.
const ROLES = [
  ['contract', /turn a request into a contract/u],
  ['gaps', /turned a request into criteria/u],
  ['judge', /You are the judge/u],
  ['mistrust', /wrote checks for a product/u],
  ['dispute', /same checks stay red/u],
  ['refute', /Reviewers reported/u],
  ['diff', /the change itself/u],
  ['request', /the original request/u],
  ['behaviour', /the running product/u],
  ['work', /You are a worker/u],
];
const role = ROLES.find(([, phrase]) => phrase.test(job.system))?.[0] ?? (job.access === 'write' ? 'work' : 'behaviour');
const turn = readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).length;
writeFileSync(path.join(notes, `${role}-${String(turn)}.json`), JSON.stringify(job));
const parts = JSON.parse(readFileSync(play, 'utf8'))[role] ?? [];
const part = parts[Math.min(turn, parts.length - 1)] ?? {};
if (part.run) execSync(part.run, { cwd: job.dir, stdio: 'ignore', shell: '/bin/bash' });
const text = typeof part.say === 'string' ? part.say : `Here you go.\n\`\`\`json\n${JSON.stringify(part.say ?? {})}\n\`\`\``;
console.log(JSON.stringify({ end: part.end ?? 'done', text, usage: { usd: 0.01, tokens: 100, requests: 1 }, isolation: 'none' }));

// Stands in for the agent host: takes a job, plays the next part of a script.
// Usage: fake-agent.mjs <play.json> <directory for notes>
import { execSync } from 'node:child_process';
import { linkSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
  ['plan', /You are a planner/u],
  ['clerk', /You decide what this changes in the contract/u],
  ['narrator', /the person it is done for asks/u],
  ['outsider', /Work has stopped/u],
  ['work', /You are a worker/u],
];
const role = ROLES.find(([, phrase]) => phrase.test(job.system))?.[0] ?? (job.access === 'write' ? 'work' : 'behaviour');
const all = JSON.parse(readFileSync(play, 'utf8'))[role] ?? [];
// A part can be meant for one task only: `for` is a text in its prompt.
const mine = all.filter((entry) => entry.for && job.prompt.includes(entry.for));
const parts = mine.length > 0 ? mine : all.filter((entry) => !entry.for);
const jobs = readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).map((name) => JSON.parse(readFileSync(path.join(notes, name), 'utf8')));
const turn = mine.length > 0 ? jobs.filter(({ prompt }) => prompt.includes(mine[0].for)).length : jobs.length;
for (let number = jobs.length; ; number += 1) {
  try {
    // Others may be writing theirs at the same time, so it appears complete or not at all.
    const file = path.join(notes, `.${String(process.pid)}`);
    writeFileSync(file, JSON.stringify({ ...job, started: Date.now() }));
    linkSync(file, path.join(notes, `${role}-${String(number)}.json`));
    unlinkSync(file);
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}
const part = parts[Math.min(turn, parts.length - 1)] ?? {};
if (part.run) execSync(part.run, { cwd: job.dir, stdio: 'ignore', shell: '/bin/bash' });
const text = typeof part.say === 'string' ? part.say : `Here you go.\n\`\`\`json\n${JSON.stringify(part.say ?? {})}\n\`\`\``;
console.log(JSON.stringify({ end: part.end ?? 'done', text, usage: { usd: 0.01, tokens: 100, requests: 1 }, isolation: 'none' }));

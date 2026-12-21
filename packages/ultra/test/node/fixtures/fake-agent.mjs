// Stands in for the agent host: takes a job, plays the next part of a script.
// Usage: fake-agent.mjs <play.json> <directory for notes>
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [play, notes] = process.argv.slice(2);
const job = JSON.parse(readFileSync(0, 'utf8'));
const role = job.access === 'write' ? 'work' : /Reviewers reported/u.test(job.system) ? 'refute' : /the change itself/u.test(job.system) ? 'diff' : 'behaviour';
const turn = readdirSync(notes).filter((name) => name.startsWith(`${role}-`)).length;
writeFileSync(path.join(notes, `${role}-${String(turn)}.json`), JSON.stringify(job));
const parts = JSON.parse(readFileSync(play, 'utf8'))[role] ?? [];
const part = parts[Math.min(turn, parts.length - 1)] ?? {};
if (part.run) execSync(part.run, { cwd: job.dir, stdio: 'ignore', shell: '/bin/bash' });
const text = typeof part.say === 'string' ? part.say : `Here you go.\n\`\`\`json\n${JSON.stringify(part.say ?? {})}\n\`\`\``;
console.log(JSON.stringify({ end: part.end ?? 'done', text, usage: { usd: 0.01, tokens: 100, requests: 1 }, isolation: 'none' }));

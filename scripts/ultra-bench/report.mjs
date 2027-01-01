#!/usr/bin/env node
/**
 * Generates the dated baseline report from ultra-bench raw results.
 *
 *   node scripts/ultra-bench/report.mjs <results.jsonl> [BASELINE.md]
 *
 * Reads one JSONL line per trial, groups by (task, arm), and appends a
 * per-task table plus aggregate summary to the report file.
 */

import { readFileSync, existsSync, writeFileSync, appendFileSync } from 'node:fs';

const path = process.argv[2];
const report = process.argv[3] ?? 'docs/ultra/bench-2026-12-29/BASELINE.md';

if (!existsSync(path)) {
  console.error(`no results file: ${path}`);
  process.exit(1);
}

const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const mean = (vs) => vs.reduce((a, b) => a + b, 0) / vs.length;
const spread = (vs, fmt) => {
  if (vs.length === 0) return fmt(0);
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const mu = mean(vs);
  return lo === hi ? fmt(mu) : `${fmt(mu)} (${fmt(lo)} to ${fmt(hi)})`;
};

// Group by task|arm|without
const groups = new Map();
for (const t of lines) {
  const key = `${t.task}|${t.arm}${t.without ? ` without ${t.without}` : ''}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(t);
}

const rows = [...groups.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([key, trials]) => {
    const [task, arm] = key.split('|');
    const scores = trials.map((t) => Number(t.score) || 0);
    const solved = trials.filter((t) => t.solved).length;
    const usd = trials.map((t) => Number(t.usd) || 0);
    const tokens = trials.map((t) => Number(t.tokens) || 0);
    const minutes = trials.map((t) => Number(t.minutes) || 0);
    const help = trials.map((t) => Number(t.help) || 0);
    return {
      task, arm, n: trials.length,
      score: spread(scores, (v) => `${(v * 100).toFixed(1)} %`),
      solved: `${solved} of ${trials.length}`,
      cost: spread(usd, (v) => `$${v.toFixed(2)}`),
      tokens: spread(tokens, (v) => `${(v / 1e6).toFixed(2)}M`),
      time: spread(minutes, (v) => `${v.toFixed(0)} min`),
      help: spread(help, (v) => `${Math.round(v * 10) / 10}`),
    };
  });

const header = `| Task | Contestant | Trials | Score | Fully solved | Cost | Tokens | Time | Times a person had to help |\n`;
const sep = `| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n`;
const body = rows.map((r) => `| ${r.task} | ${r.arm} | ${r.n} | ${r.score} | ${r.solved} | ${r.cost} | ${r.tokens} | ${r.time} | ${r.help} |`).join('\n') + '\n';

// Aggregate per task (combining arms)
const byTask = new Map();
for (const t of lines) {
  if (!byTask.has(t.task)) byTask.set(t.task, []);
  byTask.get(t.task).push(t);
}

let aggregate = '\n## Aggregate per task\n\n| Task | Single score | Ultra score | Single solved | Ultra solved | Single cost | Ultra cost | Single time | Ultra time |\n';
aggregate += '| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
for (const [task, trials] of [...byTask.entries()].sort()) {
  const single = trials.filter((t) => t.arm === 'single');
  const ultra = trials.filter((t) => t.arm === 'ultra');
  const sScore = single.length ? (single.map((t) => Number(t.score) || 0).reduce((a, b) => a + b, 0) / single.length) : 0;
  const uScore = ultra.length ? (ultra.map((t) => Number(t.score) || 0).reduce((a, b) => a + b, 0) / ultra.length) : 0;
  const sSolved = single.filter((t) => t.solved).length;
  const uSolved = ultra.filter((t) => t.solved).length;
  const sCost = single.length ? (single.map((t) => Number(t.usd) || 0).reduce((a, b) => a + b, 0) / single.length) : 0;
  const uCost = ultra.length ? (ultra.map((t) => Number(t.usd) || 0).reduce((a, b) => a + b, 0) / ultra.length) : 0;
  const sTime = single.length ? (single.map((t) => Number(t.minutes) || 0).reduce((a, b) => a + b, 0) / single.length) : 0;
  const uTime = ultra.length ? (ultra.map((t) => Number(t.minutes) || 0).reduce((a, b) => a + b, 0) / ultra.length) : 0;
  aggregate += `| ${task} | ${(sScore * 100).toFixed(1)} % | ${(uScore * 100).toFixed(1)} % | ${sSolved} of ${single.length} | ${uSolved} of ${ultra.length} | $${sCost.toFixed(2)} | $${uCost.toFixed(2)} | ${sTime.toFixed(0)} min | ${uTime.toFixed(0)} min |\n`;
}

appendFileSync(report, header + sep + body + aggregate);
console.log(`wrote ${rows.length} group rows + aggregate to ${report}`);
console.log(`total trials: ${lines.length}`);
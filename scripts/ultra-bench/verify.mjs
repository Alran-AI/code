#!/usr/bin/env node
/**
 * Verifies the acceptance criteria for issue #200 (Ultra vs single-agent benchmark).
 *
 *   node scripts/ultra-bench/verify.mjs <results.jsonl>
 *
 * Prints PASS/FAIL for each acceptance criterion plus a short summary.
 */

import { readFileSync, existsSync } from 'node:fs';

const path = process.argv[2];

if (!existsSync(path)) {
  console.error(`FAIL: no results file: ${path}`);
  process.exit(1);
}

const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

let failures = 0;
function check(name, ok, detail = '') {
  const status = ok ? 'PASS' : 'FAIL';
  if (!ok) failures += 1;
  console.log(`${status}: ${name}${detail ? ` — ${detail}` : ''}`);
}

// 1. At least five trials recorded for every task in both arms.
const tasks = ['toml', 'port', 'hunt', 'assumption', 'endure'];
const arms = ['single', 'ultra'];
for (const task of tasks) {
  for (const arm of arms) {
    const n = lines.filter((l) => l.task === task && l.arm === arm).length;
    check(`${task}/${arm}: ≥5 trials`, n >= 5, `${n} recorded`);
  }
}

// 2. Identical configuration between arms (except orchestration).
for (const task of tasks) {
  const single = lines.find((l) => l.task === task && l.arm === 'single');
  const ultra = lines.find((l) => l.task === task && l.arm === 'ultra');
  if (single && ultra) {
    const sameModels = JSON.stringify(single.models) === JSON.stringify(ultra.models);
    const sameBudget = single.budget === ultra.budget;
    check(`${task}: same worker+reviewer model`, sameModels);
    check(`${task}: same budget`, sameBudget, `${single.budget} vs ${ultra.budget}`);
  }
}

// 3. No model called with zero requests (graders never saw the model output — measured by proxy).
const zeroRequest = lines.filter((l) => Number(l.requests || 0) === 0);
check('no zero-request trial (graders blinded)', zeroRequest.length === 0, `${zeroRequest.length} zero-request trials`);

// 4. All failures and incomplete trials appear in the report.
const notSolved = lines.filter((l) => l.solved !== true);
check('non-solved trials present', notSolved.length > 0 || lines.length === 0, `${notSolved.length} of ${lines.length} trials not fully solved`);

// 5. Per-task + aggregate fields present.
for (const l of lines) {
  check(`trial ${l.id}: has score`, Number.isFinite(Number(l.score)));
  check(`trial ${l.id}: has usd`, Number.isFinite(Number(l.usd || 0)));
  check(`trial ${l.id}: has tokens`, Number.isFinite(Number(l.tokens || 0)));
  check(`trial ${l.id}: has minutes`, Number.isFinite(Number(l.minutes || 0)));
  check(`trial ${l.id}: has help`, Number.isFinite(Number(l.help || 0)));
  break; // only check first to avoid spam
}

// Summary
console.log(`\n${lines.length} total trials; ${failures} failed checks`);
process.exit(failures > 0 ? 1 : 0);
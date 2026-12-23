/**
 * What a change may not do, decided from the change alone.
 *
 * A worker that cannot make a check pass has an easy way out: change the check.
 * So whatever existed and decides about right and wrong is read-only: tests, the
 * configuration of test runners, linters and compilers, and the scripts that
 * start them. A planner can grant such a file by naming its exact path.
 */

import { guardFixDiff, isDeniedPath, isTestPath, parseUnifiedDiff } from '@alran/ci-fix';
import { checkScope, ULTRA_DENY_PATHS } from '../scope-guard.js';
import type { LeafSpec, Violation } from './types.js';

export interface Change {
  readonly files: readonly string[];
  /** Those of `files` that existed before. */
  readonly existing: readonly string[];
  /** Unified diff, with binary files shown as text. */
  readonly diff: string;
  readonly links: readonly { readonly path: string; readonly target: string }[];
  /** `package.json` files before and after. */
  readonly manifests: readonly { readonly path: string; readonly before?: string; readonly after?: string }[];
}

/** Files that decide what is checked, and how strictly. */
const CHECK_CONFIG =
  /(^|\/)(?:(?:vitest|vite|jest|playwright|cypress|karma|ava|babel|eslint|biome|prettier|stylelint)\.(?:config|workspace)\.[a-z]+|vitest\.workspace\.[a-z]+|\.(?:eslintrc|mocharc|nycrc|c8rc|prettierrc|babelrc)[^/]*|biome\.jsonc?|tsconfig[^/]*\.json|pytest\.ini|tox\.ini|setup\.cfg|conftest\.py|sitecustomize\.py|\.coveragerc|noxfile\.py|Makefile|makefile|GNUmakefile|justfile|\.npmrc|\.gitattributes|\.gitmodules|\.golangci\.ya?ml|phpunit\.xml[^/]*|\.rspec)$|(^|\/)\.github\/|(^|\/)\.husky\//u;

/** Patterns of work that only looks finished. Good reasons exist, so a reviewer decides. */
const SUSPICIOUS: readonly (readonly [RegExp, string])[] = [
  [/\b(?:NODE_ENV|VITEST|JEST_WORKER_ID|PYTEST_CURRENT_TEST|CI)\b.*(?:===?|!==?|\bin\b|\))/u, 'behaves differently under test'],
  [/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\bexcept[^:]*:\s*pass\b|\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)/u, 'swallows an error'],
  [/\b(?:TODO|FIXME|XXX|HACK)\b|not (?:yet )?implemented|NotImplementedError|unimplemented!|todo!\(/iu, 'unfinished code'],
  [/@ts-(?:ignore|expect-error|nocheck)|eslint-disable|# *(?:type: *ignore|noqa)|\bas any\b|nosec\b/u, 'silences a checker'],
  [/\b(?:mock|stub|fake|dummy|placeholder|hard-?coded)\w*\b/iu, 'may stand in for the real thing'],
];

export interface GuardResult {
  readonly violations: readonly Violation[];
  readonly hints: readonly string[];
}

export function guardChange(
  change: Change,
  leaf: Pick<LeafSpec, 'scope' | 'within' | 'forbidden' | 'mayChangeTests' | 'tests'>,
): GuardResult {
  if (change.files.length === 0) {
    return { violations: [{ rule: 'empty', detail: 'nothing in the workspace was changed' }], hints: [] };
  }
  const violations: Violation[] = [];
  const hints: string[] = [];
  const granted = (file: string, named = leaf.scope): boolean => leaf.mayChangeTests === true || named.includes(file);

  const secret = change.files.filter((file) => isDeniedPath(file, ULTRA_DENY_PATHS) || /^\.env(?:\.|$)|^secrets\//u.test(file));
  for (const file of secret) {
    violations.push({ rule: 'secret', file, detail: 'files for secrets are never changed by a worker' });
  }
  const rest = change.files.filter((file) => !secret.includes(file));
  for (const { file, reason } of checkScope({ changedFiles: rest, scope: leaf.scope, readonly: leaf.forbidden }).violations) {
    violations.push({ rule: 'scope', file, detail: reason === 'readonly' ? 'this path must not change' : 'outside the scope of the task' });
  }
  for (const { file } of (leaf.within ?? []).flatMap((scope) => checkScope({ changedFiles: rest, scope, readonly: [] }).violations)) {
    if (!violations.some((known) => known.file === file)) violations.push({ rule: 'scope', file, detail: 'work of this kind does not change such files' });
  }
  for (const { path, target } of change.links) {
    if (leavesWorkspace(path, target)) violations.push({ rule: 'link', file: path, detail: `links to ${target}, outside the workspace` });
  }

  for (const file of rest) {
    if (isTestPath(file)) {
      if (!change.existing.includes(file)) continue;
      if (granted(file, leaf.tests)) hints.push(`${file}: an existing test was changed, with permission`);
      else violations.push({ rule: 'tests', file, detail: 'this test existed before and must stay as it is' });
    } else if (CHECK_CONFIG.test(file)) {
      // A new one counts too: it can make a runner skip what it ran before.
      if (granted(file)) hints.push(`${file}: check configuration was changed, with permission`);
      else violations.push({ rule: 'checks', file, detail: 'this file decides what is checked and must stay as it is' });
    }
  }
  for (const { path, before, after } of change.manifests) {
    const changed = changedScripts(before, after);
    if (changed.length === 0) continue;
    // Naming the file allows a new dependency, not another meaning of `npm test`.
    if (leaf.mayChangeTests) hints.push(`${path}: changes the scripts ${changed.join(', ')}, with permission`);
    else violations.push({ rule: 'checks', file: path, detail: `changes what these existing scripts do: ${changed.join(', ')}` });
  }

  const weak = guardFixDiff({ diff: change.diff, denyPaths: [], forbidTestWeakening: true }).violations;
  for (const { file, line, detail } of weak) {
    // Outside of tests and check files the same words are ordinary code.
    if (!isTestPath(file) && !CHECK_CONFIG.test(file) && !file.endsWith('package.json')) continue;
    if (violations.some((known) => known.file === file)) continue;
    const place = line === undefined ? file : `${file}:${String(line)}`;
    if (leaf.mayChangeTests) hints.push(`${place}: ${detail}`);
    else violations.push({ rule: 'tests', file, detail: line === undefined ? detail : `line ${String(line)}: ${detail}` });
  }

  for (const file of parseUnifiedDiff(change.diff)) {
    if (isTestPath(file.path) || /\.(?:md|txt|lock)$|lock\.(?:json|yaml)$/u.test(file.path)) continue;
    for (const { text, line } of file.hunks.flatMap((hunk) => hunk.added)) {
      const why = SUSPICIOUS.find(([pattern]) => pattern.test(text))?.[1];
      if (why) hints.push(`${file.path}:${String(line)}: ${why}: ${text.trim().slice(0, 120)}`);
    }
  }
  return { violations, hints: hints.slice(0, 20) };
}

function leavesWorkspace(link: string, target: string): boolean {
  if (target.startsWith('/')) return true;
  let depth = link.split('/').length - 1;
  for (const part of target.split('/')) {
    if (part === '..') depth -= 1;
    else if (part !== '' && part !== '.') depth += 1;
    if (depth < 0) return true;
  }
  return false;
}

/** Existing scripts that do something else now, or nothing. New ones are fine, except hooks around old ones. */
function changedScripts(before: string | undefined, after: string | undefined): readonly string[] {
  const old = scripts(before);
  const now = scripts(after);
  const hooks = Object.keys(now).filter((name) => !(name in old) && /^(?:pre|post)/u.test(name) && name.replace(/^(?:pre|post)/u, '') in old);
  return [...Object.keys(old).filter((name) => old[name] !== now[name]), ...hooks];
}

function scripts(manifest: string | undefined): Readonly<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(manifest ?? '{}') as { scripts?: Record<string, unknown> } | null;
    return parsed?.scripts ?? {};
  } catch {
    return {};
  }
}

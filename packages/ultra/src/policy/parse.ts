/**
 * Reads the answers of models. Cheap models wrap JSON in prose, forget fields and
 * use a string where a list was asked for. All of that is accepted; what cannot be
 * read is reported as missing and never guessed.
 */

import type { Criterion, Finding, FindingProof, Handoff, Review, Verdict } from './types.js';

type Dict = Readonly<Record<string, unknown>>;

const isDict = (value: unknown): value is Dict => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The last JSON object in a text that has at least one of the wanted fields. */
export function lastObject(text: string, fields: readonly string[]): Dict | undefined {
  let found: Dict | undefined;
  for (let start = text.indexOf('{'); start >= 0; ) {
    let end = closing(text, start);
    let value = end === undefined ? undefined : parse(text.slice(start, end + 1));
    if (!value) {
      const mended = mend(text, start);
      if (mended) [value, end] = [parse(mended.text), mended.end];
    }
    if (value && fields.some((field) => field in value)) {
      found = value;
      start = text.indexOf('{', end ?? start + 1);
    } else {
      start = text.indexOf('{', start + 1);
    }
  }
  return found;
}

/** Index of the brace that closes the one at `start`, or `undefined`. */
function closing(text: string, start: number): number | undefined {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '\\') index += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) === 0) return index;
  }
  return undefined;
}

/**
 * Puts in the brackets that were forgotten before another one: `[{"a": 1]`. A text
 * that just stops is not mended; nobody knows what else was meant to be there.
 */
function mend(text: string, start: number): { readonly text: string; readonly end: number } | undefined {
  const open: string[] = [];
  let out = '';
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      out += char;
      if (char === '\\') out += text[(index += 1)] ?? '';
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') open.push('}');
    else if (char === '[') open.push(']');
    else if (char === '}' || char === ']') {
      if (!open.includes(char)) return undefined;
      while (open.at(-1) !== char) out += open.pop()!;
      open.pop();
      if (open.length === 0) return { text: out + char, end: index };
    }
    out += char;
  }
  return undefined;
}

function parse(text: string): Dict | undefined {
  for (const candidate of [text, text.replaceAll(/,(\s*[}\]])/gu, '$1')]) {
    try {
      const value: unknown = JSON.parse(candidate);
      return isDict(value) ? value : undefined;
    } catch {
      // A trailing comma is the most common mistake; the second round removes it.
    }
  }
  return undefined;
}

const MAX_TEXT = 2_000;

function line(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, MAX_TEXT);
  return value === undefined || value === null ? '' : JSON.stringify(value).slice(0, MAX_TEXT);
}

export function lines(value: unknown): readonly string[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return list.map(line).filter((entry) => entry !== '' && !/^(?:none|n\/a|-)\.?$/iu.test(entry)).slice(0, 20);
}

export function parseHandoff(text: string): Handoff {
  const found = lastObject(text, ['done', 'evidence', 'deviations', 'surprises', 'concerns', 'followUps']);
  return {
    done: lines(found?.done),
    evidence: lines(found?.evidence),
    deviations: lines(found?.deviations),
    surprises: lines(found?.surprises),
    concerns: lines(found?.concerns),
    followUps: lines(found?.followUps),
    ...(found ? {} : { missing: true }),
  };
}

/**
 * `undefined` when the answer is no review: unreadable, or an approval that does
 * not say for every criterion what was looked at.
 */
export function parseReview(text: string, criteria: readonly Criterion[]): Review | undefined {
  const found = lastObject(text, ['checked', 'findings']);
  if (!found) return undefined;
  const checked = (Array.isArray(found.checked) ? found.checked : [])
    .filter(isDict)
    .map((entry) => ({ criterion: line(entry.criterion), evidence: line(entry.evidence) }))
    .filter((entry) => entry.evidence.length >= 15);
  const findings = (Array.isArray(found.findings) ? found.findings : []).filter(isDict).map(finding).filter((entry) => entry.title !== '');
  const covered = (id: string): boolean =>
    checked.some((entry) => entry.criterion === id) || findings.some((entry) => entry.criterion === id);
  if (!findings.some((entry) => entry.blocking) && !criteria.every(({ id }) => covered(id))) return undefined;
  return { checked, findings: findings.slice(0, 10) };
}

function finding(entry: Dict): Finding {
  const proof = proofOf(isDict(entry.proof) ? entry.proof : entry);
  const criterion = line(entry.criterion);
  return {
    title: line(entry.title),
    why: line(entry.why),
    blocking: entry.blocking !== false && entry.blocking !== 'false',
    ...(criterion ? { criterion } : {}),
    ...(proof ? { proof } : {}),
  };
}

function proofOf(entry: Dict): FindingProof | undefined {
  if (typeof entry.script === 'string' && entry.script.trim() !== '') return { script: entry.script };
  if (typeof entry.file === 'string' && typeof entry.quote === 'string' && entry.quote.trim().length >= 3) {
    return { file: entry.file, quote: entry.quote };
  }
  return undefined;
}

/** Only a finding that is clearly called wrong is dropped. */
export function parseVerdicts(text: string): readonly Verdict[] {
  const found = lastObject(text, ['verdicts']);
  return (Array.isArray(found?.verdicts) ? found.verdicts : []).filter(isDict).flatMap((entry) => {
    const number = Number(entry.finding);
    const reason = line(entry.reason);
    const proof = proofOf(isDict(entry.proof) ? entry.proof : entry);
    return Number.isInteger(number)
      ? [{ finding: number, real: entry.verdict !== 'wrong' || reason === '', reason, ...(proof ? { proof } : {}) }]
      : [];
  });
}

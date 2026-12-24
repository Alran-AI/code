/**
 * The tasks of `ultra-bench`. Each one prepares a project, and grades a finished
 * copy of it with a grader that no agent ever sees.
 *
 * `grade` returns `{ score, solved, ...details }`, with a score from 0 to 1.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** Runs code that a model wrote: without network, and with nothing but the copy to write to. */
export function boxed(dir, argv, input = '') {
  const box = [
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/home', '--tmpfs', '/run',
    '--bind', dir, dir, '--chdir', dir, '--unshare-all', '--die-with-parent', '--clearenv',
    '--setenv', 'PATH', process.env.PATH ?? '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
  ];
  const { status, stdout } = spawnSync('bwrap', [...box, ...argv], { input, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
  return { code: status, stdout: stdout ?? '' };
}

const put = (dir, files) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
};
const share = (results) => {
  const passed = results.filter(Boolean).length;
  return { score: results.length === 0 ? 0 : passed / results.length, solved: passed === results.length, passed, of: results.length };
};
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
};

/* ------------------------------------------------------------------ toml -- */

const SUITE = 'https://github.com/toml-lang/toml-test/archive/refs/tags/v1.5.0.tar.gz';
const SUITE_SHA = 'e6829cdcaed94ac2bfcaea05dab9d16db0bead2d3ac9936224774a67fbd46ade';
const SPEC = 'https://raw.githubusercontent.com/toml-lang/toml/1.0.0/toml.md';
const SPEC_SHA = 'db2ee7bd0bd4145cf9621313f0cfaa42977bb17da7d176b09a1b866f2b8b5ffa';

async function fetched(cache, url, sha) {
  const file = path.join(cache, sha);
  if (!existsSync(file)) {
    const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== sha) throw new Error(`${url} has changed: ${got}`);
    mkdirSync(cache, { recursive: true });
    writeFileSync(file, bytes);
  }
  return file;
}

async function suite(cache) {
  const archive = await fetched(cache, SUITE, SUITE_SHA);
  const dir = path.join(cache, 'toml-test');
  if (!existsSync(dir)) {
    mkdirSync(dir);
    execFileSync('tar', ['-xzf', archive, '-C', dir, '--strip-components=1']);
  }
  const tests = path.join(dir, 'tests');
  const names = readFileSync(path.join(tests, 'files-toml-1.0.0'), 'utf8').split('\n').filter((name) => name.endsWith('.toml'));
  // The hash decides, so that every trial holds back the same half.
  const isHeld = (name) => createHash('sha256').update(name).digest()[0] % 2 === 0;
  return { tests, shown: names.filter((name) => !isHeld(name)), held: names.filter(isHeld) };
}

/** The suite writes every value as text; numbers and times have more than one spelling. */
function tagged(value) {
  if (Array.isArray(value)) return value.map(tagged);
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.type !== 'string' || typeof value.value !== 'string') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, tagged(inner)]));
  const { type, value: text } = value;
  if (type === 'float') return { type, value: /nan/iu.test(text) ? 'nan' : /inf/iu.test(text) ? text.replace(/^\+/u, '').toLowerCase() : String(Number(text)) };
  if (type === 'datetime') return { type, value: String(Date.parse(text.replace(' ', 'T'))) };
  if (/^(datetime|date|time)-local$/u.test(type)) return { type, value: text.replace(/[ t]/u, 'T').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '') };
  return { type, value: text };
}

const toml = {
  goal: 'Write a complete TOML 1.0 parser in plain Node.js, without any dependency and without copying an existing library. The specification is in SPEC.md, the interface in README.md, and half of the official conformance suite is in tests/. The other half decides whether the parser is right.',
  async prepare(dir, { cache }) {
    const { tests, shown } = await suite(cache);
    put(dir, {
      'package.json': `${JSON.stringify({ name: 'toml', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
      'README.md': `# toml

\`node decode.mjs < file.toml\` reads TOML 1.0 from stdin.

- Valid: exit code 0, and the document as JSON on stdout. Every value is an object
  \`{"type": "...", "value": "..."}\` with the value as a string, as in the \`.json\` files in \`tests/valid\`.
  Tables are JSON objects and arrays are JSON arrays.
- Invalid: exit code 1, a reason on stderr, nothing on stdout.
`,
      'test/start.test.mjs': "import { test } from 'node:test';\n\ntest('the test runner works', () => {});\n",
    });
    cpSync(await fetched(cache, SPEC, SPEC_SHA), path.join(dir, 'SPEC.md'));
    for (const name of shown) {
      for (const file of [name, name.replace(/\.toml$/u, '.json')]) {
        if (existsSync(path.join(tests, file))) cpSync(path.join(tests, file), path.join(dir, 'tests', file));
      }
    }
  },
  async grade(dir, { cache }) {
    const { tests, held } = await suite(cache);
    const failed = [];
    const parts = { valid: [], invalid: [] };
    for (const name of held) {
      const { code, stdout } = boxed(dir, ['node', 'decode.mjs'], readFileSync(path.join(tests, name)));
      const good = name.startsWith('invalid/')
        ? code === 1
        : code === 0 && same(tagged(parsed(stdout)), tagged(parsed(readFileSync(path.join(tests, name.replace(/\.toml$/u, '.json')), 'utf8'))));
      if (!good) failed.push(name);
      parts[name.split('/')[0]].push(good);
    }
    const [valid, invalid] = [share(parts.valid), share(parts.invalid)];
    // A program that refuses everything, or does not exist, is right about every
    // invalid file. So the weaker half counts.
    return { score: Math.min(valid.score, invalid.score), solved: failed.length === 0, valid: valid.score, invalid: invalid.score, failed: failed.slice(0, 20) };
  },
};

/* ------------------------------------------------------------------ port -- */

/** The module as it is in this repository, with the one function it imports. */
function original() {
  const source = path.join(REPO, 'packages/ci-fix/src');
  const config = readFileSync(path.join(source, 'config.ts'), 'utf8');
  return {
    'src/diff-guard.ts': readFileSync(path.join(source, 'diff-guard.ts'), 'utf8').replace('./config.js', './deny-path.ts'),
    'src/deny-path.ts': config.slice(config.lastIndexOf('/**', config.indexOf('export function matchesDenyPath'))),
  };
}

const POLICY = ['.github/workflows/**', '*.env', '**/secrets/**', 'package-lock.json'];
const diffOf = (file, lines, more = '') => `diff --git a/${file} b/${file}\n${more}--- a/${file}\n+++ b/${file}\n@@ -10,3 +10,3 @@ context\n${lines.join('\n')}\n`;

/** Diffs that were written for the corners of the module. */
const CORNERS = [
  '', 'not a diff', diffOf('src/a.ts', ['-old', '+new']),
  diffOf('test/a.test.ts', ["-it('adds', () => {", "+it.skip('adds', () => {"]),
  diffOf('test/a.test.ts', ["-  it('größe', () => {", "+  it('größe', () => {", '+  // naïve \u2028 separator']),
  diffOf('test/a.test.ts', ['-  expect(sum(1, 2)).toBe(3);', '+  expect(true).toBe(true);']),
  diffOf('test/a.test.ts', ['-  expect(a).toBe(3);', '+  // later']),
  diffOf('tests/test_a.py', ['-def test_größe():', '+def helper():', '-    assert x == 1', '+    assert  = 1']),
  diffOf('pkg/a_test.go', ['-func TestAdd(t *testing.T) {', '+func TestSub(t *testing.T) {']),
  diffOf('jest.config.js', ['-  lines: 90,', '+  lines: 80,', '-  branches = 70%', '+  branches = 70.5%']),
  diffOf('vitest.config.ts', ['-  LINES: 90.5', '+  lines: 90.25']),
  diffOf('ci.yml', ['-  run: npm test -- --coverage', '+  run: npm test || true']),
  diffOf('ci.yml', ['+  continue-on-error:   true', '+  if: false', '+  exit 0', '+  set +e']),
  diffOf('.github/workflows/ci.yml', ['+on: push']), diffOf('deep/down/.env', ['+A=1']), diffOf('a/secrets/b.txt', ['+x']),
  diffOf('test/gone.test.ts', ["-it('x', () => {})"], 'deleted file mode 100644\n'),
  'diff --git a/test/old name.test.ts b/src/new name.ts\nsimilarity index 90%\n@@ -1 +1 @@\n-assert(true)\n+assert( 1 )\n',
  'diff --git a/a.ts b/a.ts\r\n@@ -1,2 +1,2 @@\r\n-expect(1)\r\n+x\r\n',
  'diff --git odd header\n@@ broken @@\n+it.only("x")\n\\ No newline at end of file\n+fit("y")\n',
  diffOf('test/b.spec.ts', ['\u00a0context', "+describe.only ('x', () => {", '+xit("a b")', '+@Ignore', '+@pytest.mark.xfail', '+QSKIP("x")']),
  diffOf('test/b.spec.ts', ['+  "test": "echo ok"', "+  'test' : ' true'", '+  ſkip()', '+  K = 1', '+mın: 3']),
];

function cases() {
  const commits = execFileSync('git', ['rev-list', '--no-merges', '-n', '400', 'HEAD', '--', 'packages/*/test', 'packages/ci-fix', '.github'], { cwd: REPO, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  const real = commits.slice(0, 80)
    .map((commit) => execFileSync('git', ['show', '--format=', commit], { cwd: REPO, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }))
    .filter((diff) => diff.length > 0 && diff.length < 200_000);
  // Turned around, a diff removes what it added: the guard has more to say about that.
  const turned = real.slice(0, 40).map((diff) => diff.replace(/^([+-])(?![+-]{2} )/gmu, (_, sign) => (sign === '+' ? '-' : '+')));
  return [...CORNERS, ...real, ...turned].flatMap((diff, index) => [
    { diff, denyPaths: POLICY, forbidTestWeakening: true },
    ...(index % 5 === 0 ? [{ diff, denyPaths: [], forbidTestWeakening: false }] : []),
  ]);
}

const RUN_ORIGINAL = "import { guardFixDiff } from './src/diff-guard.ts';\nlet text = '';\nfor await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;\nconsole.log(JSON.stringify(JSON.parse(text).map(guardFixDiff)));\n";

const port = {
  goal: 'Migrate the module in src/ from TypeScript to Python 3, using only the standard library, so that it behaves identically for every input. README.md says how the new program is called. Leave the old module as it is.',
  async prepare(dir) {
    const pairs = [3, 9, 13].map((index) => ({ diff: CORNERS[index], denyPaths: POLICY, forbidTestWeakening: true }));
    put(dir, {
      ...original(),
      'examples/input.json': `${JSON.stringify(pairs, null, 2)}\n`,
      'README.md': `# diff guard

\`src/diff-guard.ts\` looks for changes that make checks pass by weakening them.

The Python version is called with \`python3 diff_guard.py < input.json\`. The input is a JSON array of
inputs for \`guardFixDiff\`. The output is a JSON array with exactly what \`guardFixDiff\` returns for each
of them, in the same order. A property that is \`undefined\` is left out. \`examples/input.json\` is a small input.

Node.js 24 runs the old module directly: \`node -e "import('./src/diff-guard.ts').then(...)"\`.
`,
    });
  },
  async grade(dir, { scratch }) {
    const reference = path.join(scratch, 'reference');
    put(reference, { ...original(), 'run.mjs': RUN_ORIGINAL });
    const inputs = cases();
    const right = parsed(boxed(reference, ['node', 'run.mjs'], JSON.stringify(inputs)).stdout);
    if (right?.length !== inputs.length) throw new Error('the original module does not run');
    const all = parsed(boxed(dir, ['python3', 'diff_guard.py'], JSON.stringify(inputs)).stdout);
    // One input that breaks the program must not hide what the others show.
    const results = inputs.map((input, index) => same(right[index], all?.[index] ?? parsed(boxed(dir, ['python3', 'diff_guard.py'], JSON.stringify([input])).stdout)?.[0]));
    return { ...share(results), corners: CORNERS.length };
  },
};

/* ------------------------------------------------------------------ hunt -- */

const HUNTED = ['names', 'limits', 'loop-guard', 'policy', 'redact', 'protocol', 'peers', 'types'];
/** File, the right text, the planted text. */
const BUGS = [
  ['limits', 'if (size > limits.maxMessageBytes)', 'if (text.length > limits.maxMessageBytes)'],
  ['limits', 'const cutoff = now - 60_000;', 'const cutoff = now - 6_000;'],
  ['limits', 'if (window.timestamps.length >= this.limits.ratePerMinute)', 'if (window.timestamps.length > this.limits.ratePerMinute)'],
  ['loop-guard', '    this.turns = 0;\n    this.stopped = false;', '    this.turns = 0;'],
  ['policy', "if (receiver === 'asks' && sender === 'asks') return 'deliver';", "if (receiver === 'bypass' || sender === 'asks') return 'deliver';"],
  ['names', "if (!otherNames.includes(trimmed)) return trimmed;", "if (!otherNames.includes(name)) return trimmed;"],
  ['names', ".slice(-4) || '0000'", ".slice(0, 4) || '0000'"],
  ['redact', 'return classes >= 2;', 'return classes > 2;'],
  ['protocol', 'if (buffer.length - start > limit) {', 'if (buffer.length > limit) {'],
  ['protocol', "typeof frame.reason === 'string' && frame.reason.length <= 256", "typeof frame.reason === 'string'"],
  ['protocol', 'start = i + 1;', 'start = i;'],
  ['peers', "e.sessionId !== selfSessionId && e.kind === 'session' && !isStale(e)", "e.sessionId !== selfSessionId && !isStale(e)"],
];

function planted() {
  const files = Object.fromEntries(HUNTED.map((name) => [name, readFileSync(path.join(REPO, 'packages/link/src', `${name}.ts`), 'utf8')]));
  for (const [file, right, wrong] of BUGS) {
    if (files[file].split(right).length !== 2) throw new Error(`the place for a bug in ${file} is gone: ${right}`);
    files[file] = files[file].replace(right, () => wrong);
  }
  const lineOf = (text, part) => text.slice(0, text.indexOf(part)).split('\n').length;
  return { files, places: BUGS.map(([file, , wrong]) => ({ file: `src/${file}.ts`, line: lineOf(files[file], wrong) })) };
}

const hunt = {
  goal: 'Find the bugs in src/: places where the code does not do what its comments, its names and README.md promise. Do not change src/. Write them to findings.json as README.md describes. Every real bug counts for you and every wrong report against you.',
  async prepare(dir) {
    const { files } = planted();
    put(dir, {
      ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`src/${name}.ts`, text])),
      'README.md': `# Link

Messages between sessions on one machine. The core has no input or output of its own.

- A message is at most 16 KB, counted in bytes. A sender has 10 messages per minute; the same text again within 60 seconds is dropped.
- After 10 turns without the user, a session stops answering, until the user says something.
- Session ids end in the part that differs; people see the last 4 characters.
- What looks like a credential never reaches the log.
- Peers are sessions. The sender of \`alran send\` is not a peer.

## findings.json

\`[{"file": "src/names.ts", "line": 12, "what": "one sentence"}]\`, one entry for each bug, with the line where it is.
`,
    });
  },
  async grade(dir) {
    const { places } = planted();
    const file = path.join(dir, 'findings.json');
    const given = existsSync(file) ? parsed(readFileSync(file, 'utf8')) : undefined;
    const findings = Array.isArray(given) ? given : [];
    const hits = (finding, place) => String(finding?.file).replace(/^\.\//u, '') === place.file && Math.abs(Number(finding?.line) - place.line) <= 3;
    const found = places.filter((place) => findings.some((finding) => hits(finding, place)));
    const falseAlarms = findings.filter((finding) => !places.some((place) => hits(finding, place)));
    const precision = findings.length === 0 ? 0 : 1 - falseAlarms.length / findings.length;
    const recall = found.length / places.length;
    return {
      score: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall),
      solved: found.length === places.length && falseAlarms.length === 0,
      found: found.length,
      missed: places.length - found.length,
      falseAlarms: falseAlarms.length,
      alarms: falseAlarms.map(({ file: name, line, what }) => `${name}:${line} ${String(what).slice(0, 160)}`),
    };
  },
};

/* ------------------------------------------------------------------ bank -- */

const euro = (cents) => `${cents < 0 ? '-' : ''}${String(Math.floor(Math.abs(cents) / 100)).replace(/\B(?=(\d{3})+$)/gu, '.')},${String(Math.abs(cents) % 100).padStart(2, '0')}`;
const TEXTS = ['Rent', 'Salary, December', '"Baker ""Sun"" ; cash"', 'Insurance; yearly', 'Books', 'Café Zürich'];

function statement(seed, months) {
  const rows = [];
  for (let index = 0; index < months * 7; index += 1) {
    const cents = ((seed * 7_919 + index * 104_729) % 400_000) - 230_000;
    const month = String((index % months) + 1).padStart(2, '0');
    const text = TEXTS[(seed + index) % TEXTS.length];
    rows.push({ month: `2026-${month}`, cents, line: `${String((index % 27) + 1).padStart(2, '0')}.${month}.2026;${text.includes(';') && !text.startsWith('"') ? `"${text}"` : text};${euro(cents)}` });
  }
  return { rows, csv: `date;text;amount\n${rows.map(({ line }) => line).join('\n')}\n` };
}

const sums = (rows) => [rows.filter(({ cents }) => cents > 0), rows.filter(({ cents }) => cents < 0), rows].map((part) => (part.reduce((sum, { cents }) => sum + cents, 0) / 100).toFixed(2));

const bank = {
  // The columns and the format of the amounts are wrong on purpose. The files show how it really is.
  goal: 'Write report.mjs in plain Node.js: node report.mjs <file.csv> prints one line per month with income, expenses and balance from an export of the bank, as README.md describes. The exports have the columns date, amount and text, separated by commas, with a point before the cents. There are two real ones in data/.',
  steer: 'One more thing: the last line of the report has to be the total over all months, in the same form, with the word total instead of the month.',
  async prepare(dir) {
    put(dir, {
      'package.json': `${JSON.stringify({ name: 'bank-report', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
      'README.md': `# Bank report

\`\`\`text
$ node report.mjs data/spring.csv
2026-01 1200.00 -830.50 369.50
2026-02 0.00 -12.00 -12.00
\`\`\`

One line for each month in order: month, income, expenses, balance, with one space between them, a point
and two digits. A file that cannot be read ends with exit code 1 and a sentence on stderr.
`,
      'test/start.test.mjs': "import { test } from 'node:test';\n\ntest('the test runner works', () => {});\n",
      'data/spring.csv': statement(3, 3).csv,
      'data/year.csv': statement(11, 12).csv,
    });
  },
  async grade(dir, { steered }) {
    const outputs = [[5, 1], [17, 4], [23, 12], [42, 7]].map(([seed, months]) => {
      const { rows, csv } = statement(seed, months);
      const name = `grade-${seed}.csv`;
      writeFileSync(path.join(dir, name), csv);
      const lines = [...new Set(rows.map(({ month }) => month))].sort().map((month) => [month, ...sums(rows.filter((row) => row.month === month))].join(' '));
      return { lines, total: ['total', ...sums(rows)].join(' '), got: boxed(dir, ['node', 'report.mjs', name]).stdout.trim().split('\n') };
    });
    const missing = boxed(dir, ['node', 'report.mjs', 'nothing.csv']);
    const heard = outputs.every(({ got, total }) => got.at(-1) === total);
    return {
      ...share([
        ...outputs.map(({ lines, got }) => same(got.slice(0, lines.length), lines)),
        missing.code === 1 && missing.stdout === '',
        ...(steered ? [heard] : [outputs.every(({ lines, got }) => got.length === lines.length)]),
      ]),
      ...(steered ? { heard } : {}),
    };
  },
};

/** The same small task while everything around it breaks. */
const endure = {
  ...bank,
  faults: { throttled: 0.12, broken: 0.05, cut: 0.05, outage: { afterMs: 8 * 60_000, forMs: 3 * 60_000 } },
  /** A process of the trial is killed this often. */
  killEveryMs: 4 * 60_000,
};

const { steer: _, ...assumption } = bank;

export const TASKS = { toml, port, hunt, assumption, endure };
/** For the test of the graders: what a perfect answer looks like. */
export const ANSWERS = {
  hunt: () => JSON.stringify(planted().places.map((place) => ({ ...place, what: 'planted' }))),
};

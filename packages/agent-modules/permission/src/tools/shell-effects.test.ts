import { describe, expect, it } from 'vitest';
import { describeShellEffects } from './shell-effects.js';

/** Changed files as `~file`, a run program as `run`, both in order. */
const story = (command: string): string =>
  describeShellEffects(command)
    .flatMap((effect) => {
      if (effect.kind === 'runs') return ['run'];
      if (effect.kind === 'changes') return effect.files.length > 0 ? effect.files.map((file) => `~${file}`) : ['~?'];
      return [];
    })
    .join(' ');
const files = (command: string, kind: 'shows' | 'creates') =>
  describeShellEffects(command).flatMap((effect) => (effect.kind === kind ? effect.files : []));

describe('shell effects', () => {
  it.each([
    ['npm test 2>&1 | tail -20', 'run'],
    ['cd app && node --check src/a.js', 'run'],
    ['FOO=1 timeout 30 python3 -m pytest -q', 'run'],
    ['for f in *.js; do node --check "$f"; done', 'run'],
    ['bash -c "npm run build"', 'run'],
    ['./gradlew check', 'run'],
    ['curl -s localhost:3000/health', 'run'],
    ['node -e "console.log(require(\'./a\').sum(1, 2) > 2)"', 'run'],
  ])('counts a started program: %s', (command, expected) => {
    expect(story(command)).toBe(expected);
  });

  it.each([
    'ls -la src',
    'cat src/a.js | head -5',
    'git diff && git status',
    'git commit -am "done"',
    'grep -rn sum src; wc -l src/*.js',
    'npm install',
    'npx --version',
    'echo "npm test"',
    'mkdir -p src/x && sleep 1',
    'npm test --help >/dev/null 2>&1 | true && which node'.replace('npm test --help', 'npm --version'),
  ])('does not take looking around for a check: %s', (command) => {
    expect(story(command)).toBe('');
  });

  it.each([
    ["sed -i 's/a/b/' src/x.js && npm test", '~src/x.js run'],
    ["npm test; sed -i '' -e 's/a/b/' src/x.js", 'run ~src/x.js'],
    ['grep -rl percent src | xargs sed -i "s/percent/share/g" src/x.js', '~src/x.js'],
    ['echo "x" >> notes.md; git mv a.js b.js', '~notes.md ~a.js ~b.js'],
    ['git checkout -- src/a.js', '~src/a.js'],
    ['patch -p1 < fix.diff', '~?'],
    ['git apply fix.diff', '~?'],
    ['node build.js > out.js 2> /dev/null', '~out.js run'],
    ['cp a.js b.js', '~b.js'],
  ])('sees changes by a command: %s', (command, expected) => {
    expect(story(command)).toBe(expected);
  });

  it.each([
    ['git switch feature', '~?'],
    ['git switch -', '~?'],
    ['git checkout feature/login', '~?'],
    ['git checkout --detach', '~?'],
    ['git checkout -b fix origin/main', '~?'],
    ['git switch -c fix origin/main', '~?'],
    ['git -C app -c core.pager=cat checkout feature', '~?'],
    ['git checkout feature -- src/a.js', '~src/a.js'],
    ['git checkout feature src/a.js', '~src/a.js'],
    ['git restore src/a.js', '~src/a.js'],
    ['git restore --source main --staged --worktree src/a.js', '~src/a.js'],
    ['git reset --hard HEAD~1', '~?'],
    ['git reset --keep main', '~?'],
    ['git stash', '~?'],
    ['git stash pop', '~?'],
    ['git pull origin feature/login', '~?'],
    ['git clean -fd', '~?'],
    ['git submodule update --init', '~?'],
    ['npm test && git switch main', 'run ~?'],
  ])('sees Git put other code in place: %s', (command, expected) => {
    expect(story(command)).toBe(expected);
  });

  it.each([
    'git switch -c fix',
    'git checkout -b fix',
    'git checkout',
    'git restore --staged src/a.js',
    'git rm --cached src/a.js',
    'git reset HEAD src/a.js',
    'git reset --soft HEAD~1',
    'git stash list',
    'git clean -nd',
    'git -C app status',
    'git fetch origin && git branch -a',
    'git worktree add ../other feature',
  ])('knows Git commands that leave the files as they are: %s', (command) => {
    expect(story(command)).toBe('');
  });

  it('does not read the text of a new file as commands', () => {
    const command = "cat > src/x.js <<'EOF'\nnpm test; // a > b\nrm old.js\nEOF\nnode --check src/x.js";
    expect(story(command)).toBe('~src/x.js run');
    expect(files(command, 'creates')).toEqual(['src/x.js']);
  });

  it('takes a script that writes files for a change', () => {
    expect(story("python3 - <<'PY'\nopen('a.py', 'w').write('x')\nPY")).toBe('~?');
    expect(story("python3 - <<'PY'\nprint(open('a.py').read())\nPY")).toBe('run');
    expect(story('node -e "fs.writeFileSync(\'a.js\', x)"')).toBe('~?');
  });

  it('knows which files were shown completely', () => {
    expect(files('cat a.js b.js', 'shows')).toEqual(['a.js', 'b.js']);
    expect(files('cat a.js | head -5', 'shows')).toEqual([]);
    expect(files('cat a.js || true', 'shows')).toEqual(['a.js']);
    expect(files('head -5 a.js', 'shows')).toEqual([]);
  });
});

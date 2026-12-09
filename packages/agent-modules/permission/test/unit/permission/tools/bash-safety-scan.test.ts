import { describe, expect, it } from 'vitest';

import {
  bashCommandIsSafe,
  stripDataHeredocBodies,
} from '../../../../src/tools/bash-safety-scan.js';
import { evaluateBashStatic } from '../../../../src/tools/bash-permission.js';

describe('stripDataHeredocBodies', () => {
  it('drops a data heredoc body and keeps the next command on its own line', () => {
    expect(stripDataHeredocBodies("cat <<'EOF'\nsecret text\nEOF\nls -la")).toBe(
      "cat <<'EOF'\nls -la",
    );
  });

  it('drops every data heredoc body in a compound command', () => {
    expect(stripDataHeredocBodies("cat <<'A' && cat <<'B'\none\nA\ntwo\nB\necho done")).toBe(
      "cat <<'A' && cat <<'B'\n\necho done",
    );
  });

  it.each([
    "bash <<'EOF'\necho hi\nEOF",
    "cat <<'EOF' | sh\necho hi\nEOF",
    'echo "<<EOF"\necho hi\nEOF',
    'echo plain',
    'cat <<EOF\n$(date)\nEOF',
    'cat <<EOF\n`date`\nEOF',
    'cat <<EOF\n$\\\n(date)\nEOF',
    "{\ncat <<'EOF'\necho hi\nEOF\n} | sh",
    "tee >(sh) <<'EOF'\necho hi\nEOF",
    "cat > run.sh <<'EOF'\necho hi\nEOF\n./run.sh",
    "ssh host <<'EOF'\necho hi\nEOF",
    "cat <<'EOF' | xargs echo\nhi\nEOF",
    "git -c alias.run='!sh' run <<'EOF'\necho hi\nEOF",
    "git run <<'EOF'\necho hi\nEOF",
    "gh pr create --body-file - <<'EOF'\nhi\nEOF",
    "git -C \"$(pwd)\" commit -F - <<'EOF'\nhi\nEOF",
    "tee >\\\n(sh) <<'EOF'\nhi\nEOF",
    "./cat <<'EOF'\nhi\nEOF",
    "PATH=.; cat <<'EOF'\nhi\nEOF",
    "cat () { sh; }; cat <<'EOF'\nhi\nEOF",
    "( cat <<'EOF'\nhi\nEOF\n)",
    " PATH=.; cat <<'EOF'\nhi\nEOF",
    "printf -v PATH %s .; cat <<'EOF'\nhi\nEOF",
    "cat >> .git/config <<'EOF'\n[core]\nEOF\ngit commit --allow-empty",
    // Without `-F -`, or with an editor/interactive option, git hands stdin on.
    "git commit --allow-empty <<'EOF'\nhi\nEOF",
    "git commit -F - --edit <<'EOF'\nhi\nEOF",
    "git commit -eF - <<'EOF'\nhi\nEOF",
    "git tag -a v1 <<'EOF'\nhi\nEOF",
    "git notes add <<'EOF'\nhi\nEOF",
    "git add -p <<'EOF'\ny\nEOF",
  ])('returns the command unchanged when the body may run: %j', (command) => {
    expect(stripDataHeredocBodies(command)).toBe(command);
  });

  it.each([
    ["cat <<'EOF'\n`date` $(date)\nEOF\nls", "cat <<'EOF'\nls"],
    ['cat <<"EOF"\n$(date)\nEOF\nls', 'cat <<"EOF"\nls'],
    ['cat <<\\EOF\n$(date)\nEOF\nls', 'cat <<\\EOF\nls'],
    ['cat <<EOF\n$HOME only\nEOF\nls', 'cat <<EOF\nls'],
    ["git -C ../repo commit -F - <<'EOF'\nmsg\nEOF", "git -C ../repo commit -F - <<'EOF'\n"],
    ["git add -A && git commit -F - <<'EOF'\nmsg\nEOF", "git add -A && git commit -F - <<'EOF'\n"],
    ["git commit --file=- <<'EOF'\nmsg\nEOF", "git commit --file=- <<'EOF'\n"],
    ["git commit -F- <<'EOF'\nmsg\nEOF", "git commit -F- <<'EOF'\n"],
    ["git notes add -F - <<'EOF'\nmsg\nEOF", "git notes add -F - <<'EOF'\n"],
    // Option-looking text inside the body is not a git argument.
    ["git commit -F - <<'EOF'\nfix: drop --edit\nEOF", "git commit -F - <<'EOF'\n"],
  ])('treats substitution text as data when the shell does not run it: %j', (command, expected) => {
    expect(stripDataHeredocBodies(command)).toBe(expected);
  });
});

// Regression: upstream "worktree sessions and subagents refusing commands
// that name a path or branch such as `tests/eval` or `x/source`".
// `/\beval\b/` treats `eval` as a *path segment* (`tests/eval`, `a/b/c/eval`)
// as the shell `eval` builtin because `/` is a regex word boundary, so any
// command naming an `eval` segment is refused (ask) even though it is a
// plain path/branch argument, not code execution. `source` is already
// anchored to command position (`^\s*source\s+`), so `x/source` is fine.
describe('bashCommandIsSafe eval path-segment false positive', () => {
  const ctx = { workingDirectory: '/tmp/ws', homeDir: '/tmp/home' } as never;

  it.each([
    'cat tests/eval/foo.txt',
    'cat tests/eval',
    'cat a/b/c/eval',
    'cat tests/eval.ts',
    'ls tests/eval',
    'git checkout tests/eval',
    'git checkout x/source',
    'cat x/source',
    'cat a/b/c.txt',
    'cat ./rel/path.txt',
    'cat tests/source/x',
  ])('allows a path/branch token containing slash segments: %j', (command) => {
    expect(bashCommandIsSafe(command)).toBeNull();
    expect(evaluateBashStatic(command, [], ctx, 'default').verdict).toBe('allow');
  });

  it.each([
    'eval foo',
    'eval $(cat x)',
    'cat foo; eval bar',
    'ls | eval x',
    'command eval foo',
    'env eval foo',
    'sudo eval foo',
    'xargs eval foo',
    'timeout 5 eval foo',
    'FOO=1 eval foo',
    '/bin/eval foo',
    '(eval foo)',
    'source x/source',
    'cat ../escape',
  ])('still refuses a real eval/source invocation: %j', (command) => {
    if (command === 'cat ../escape') {
      // Workspace-escape is a different layer (local-runtime checkers);
      // here we only assert eval/source does not fire on a traversal path.
      expect(bashCommandIsSafe(command)).toBeNull();
      return;
    }
    expect(bashCommandIsSafe(command)).not.toBeNull();
    expect(evaluateBashStatic(command, [], ctx, 'default').verdict).not.toBe('allow');
  });
});

export interface DiffLine {
  type: 'same' | 'add' | 'del' | 'meta';
  text: string;
}

const MAX_CELLS = 4_000_000;

/** Line diff of two texts by their longest common subsequence. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.replace(/\n$/u, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/u, '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const middle: DiffLine[] = [];
  if (x.length * y.length > MAX_CELLS) {
    middle.push(...x.map((text): DiffLine => ({ type: 'del', text })), ...y.map((text): DiffLine => ({ type: 'add', text })));
  } else {
    const width = y.length + 1;
    const table = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i -= 1) {
      for (let j = y.length - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          x[i] === y[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push({ type: 'same', text: x[i]! });
        i += 1;
        j += 1;
      } else if (i < x.length && (j >= y.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
        middle.push({ type: 'del', text: x[i++]! });
      } else {
        middle.push({ type: 'add', text: y[j++]! });
      }
    }
  }
  const same = (text: string): DiffLine => ({ type: 'same', text });
  return [...a.slice(0, start).map(same), ...middle, ...a.slice(a.length - end).map(same)];
}

/** Lines of a unified diff, as `git diff` prints it. */
export function parsePatch(patch: string): DiffLine[] {
  return patch.replace(/\n$/u, '').split('\n').map((line): DiffLine => {
    if (/^(diff |index |--- |\+\+\+ |@@|commit |Author:|new file|deleted file|rename |similarity )/u.test(line)) {
      return { type: 'meta', text: line };
    }
    if (line.startsWith('+')) return { type: 'add', text: line.slice(1) };
    if (line.startsWith('-')) return { type: 'del', text: line.slice(1) };
    return { type: 'same', text: line.startsWith(' ') ? line.slice(1) : line };
  });
}

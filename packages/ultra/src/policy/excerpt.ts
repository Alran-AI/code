/** Finds the few lines of a long output that say what is wrong. */

const TELLING = /\b(?:error|fail(?:ed|ure|s)?|assert\w*|expected|actual|received|exception|traceback|panic|cannot|undefined|defect)\b|[✗✘×]|^E\s/iu;
// eslint-disable-next-line no-control-regex
const COLOR = /\u001B\[[0-9;?]*[A-Za-z]/gu;

export function excerpt(output: string, maxLines = 40, maxChars = 4_000): string {
  const lines = output.replaceAll(COLOR, '').split(/\r?\n/u).map((line) => line.trimEnd().slice(0, 300)).filter((line) => line !== '');
  if (lines.length > maxLines) {
    const keep = new Set<number>();
    // The first failures explain the later ones; the end holds the summary.
    for (const [index, line] of lines.entries()) {
      if (keep.size >= maxLines - 8) break;
      if (TELLING.test(line)) for (let near = Math.max(0, index - 1); near <= index + 2 && near < lines.length; near += 1) keep.add(near);
    }
    for (let index = lines.length - 8; index < lines.length; index += 1) keep.add(index);
    const chosen = [...keep].sort((a, b) => a - b);
    return clip(chosen.map((index, at) => (at > 0 && chosen[at - 1] !== index - 1 ? `...\n${lines[index]!}` : lines[index]!)).join('\n'), maxChars);
  }
  return clip(lines.join('\n'), maxChars);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max * 0.7)}\n...\n${text.slice(-max * 0.3)}`;
}

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadStrategies } from '../../src/node/index.js';

const dirs: string[] = [];
const dir = (): string => {
  const made = mkdtempSync(path.join(tmpdir(), 'ultra-strategies-'));
  dirs.push(made);
  return made;
};
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }); });

it('reads own strategies; the later folder wins, and a missing folder is none', () => {
  const [home, project] = [dir(), dir()];
  const text = (description: string): string => `---\nname: legal\ndescription: ${description}\n---\n\n## work\n\nWrite plainly.\n`;
  writeFileSync(path.join(home, 'legal.md'), text('from home'));
  writeFileSync(path.join(project, 'legal.md'), text('from the project'));
  writeFileSync(path.join(project, 'notes.txt'), 'not a strategy');
  const known = loadStrategies([home, project, path.join(home, 'missing')]);
  expect(known.find(({ name }) => name === 'legal')?.description).toBe('from the project');
  expect(known.filter(({ name }) => name === 'legal')).toHaveLength(1);
  expect(known.map(({ name }) => name)).toContain('build');
});

it('names the file that cannot be read', () => {
  const home = dir();
  writeFileSync(path.join(home, 'broken.md'), 'no head at all');
  expect(() => loadStrategies([home])).toThrow(/broken\.md/u);
});

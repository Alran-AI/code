import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countAlranPrefixUpdateBlockers,
  registerAlranPrefixProcess,
} from '../../src/update/prefix-process-registry.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makePrefix(): { readonly root: string; readonly entry: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'alran-prefix-marker-'));
  roots.push(root);
  const entry = path.join(root, 'lib', 'node_modules', 'alran', 'dist', 'cli.js');
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, '');
  writeFileSync(
    path.join(root, 'install.json'),
    JSON.stringify({ product: 'alran-code', updateOwner: 'npm-prefix', prefix: root }),
  );
  return { root, entry };
}

describe('lightweight npm-prefix process registry', () => {
  it('registers help/version processes as update blockers and removes the marker', () => {
    const { root, entry } = makePrefix();
    const remove = registerAlranPrefixProcess(entry);
    const marker = path.join(root, '.alran-active', `${process.pid}.json`);

    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ pid: process.pid });
    expect(countAlranPrefixUpdateBlockers(root, 0)).toBe(1);

    remove?.();
    expect(countAlranPrefixUpdateBlockers(root, 0)).toBe(0);
  });

  it('does not register regular global installs without an npm-prefix receipt', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'alran-global-marker-'));
    roots.push(root);
    const entry = path.join(root, 'lib', 'node_modules', 'alran', 'dist', 'cli.js');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, '');

    expect(registerAlranPrefixProcess(entry)).toBeUndefined();
    expect(countAlranPrefixUpdateBlockers(root, 0)).toBe(0);
  });
});

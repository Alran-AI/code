/**
 * Finds the project's own checks. The detection is the one of the CI fixer, so that
 * both never disagree about what "test" means for the same repository.
 */

import { detectProjectCommands } from '@alran/ci-fix';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface UltraGates {
  readonly test: readonly string[];
  readonly lint: readonly string[];
  readonly build: readonly string[];
}

export interface UltraGateSources {
  readonly packageJson?: { readonly scripts?: Record<string, string | undefined> };
  readonly pyproject?: string;
  readonly cargo?: string;
  readonly goMod?: string;
  readonly makefile?: string;
}

/** Returns the test/lint/build commands Ultra will use as full-suite gates. */
export function detectUltraGates(sources: UltraGateSources): UltraGates {
  const commands = detectProjectCommands(sources);
  return {
    test: [...commands.test],
    lint: [...commands.lint],
    build: [...commands.build],
  };
}

/** Reads the files the detection needs. One that cannot be read is skipped, not guessed at. */
export function readGateSources(root: string): UltraGateSources {
  const read = (file: string): string | undefined => {
    const full = path.join(root, file);
    if (!existsSync(full)) return undefined;
    try {
      return readFileSync(full, 'utf8');
    } catch {
      return undefined;
    }
  };

  const packageJsonText = read('package.json');
  let packageJson: UltraGateSources['packageJson'];
  if (packageJsonText) {
    try {
      packageJson = JSON.parse(packageJsonText) as UltraGateSources['packageJson'];
    } catch {
      packageJson = undefined;
    }
  }

  const pyproject = read('pyproject.toml');
  const cargo = read('Cargo.toml');
  const goMod = read('go.mod');
  const makefile = read('Makefile');

  return {
    ...(packageJson ? { packageJson } : {}),
    ...(pyproject ? { pyproject } : {}),
    ...(cargo ? { cargo } : {}),
    ...(goMod ? { goMod } : {}),
    ...(makefile ? { makefile } : {}),
  };
}

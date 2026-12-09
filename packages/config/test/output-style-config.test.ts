import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveConfigFromRaw } from '../src/config.js';
import {
  CONCISE_OUTPUT_STYLE_PROMPT,
  EXPLANATORY_OUTPUT_STYLE_PROMPT,
  OUTPUT_STYLE_MAX_LENGTH,
  normalizeOutputStyle,
  outputStylePromptAddition,
  parseOutputStyle,
} from '../src/output-style-config.js';
import { loadConfigFromFile } from '../src/file-loader.js';

describe('output style parsing (resolveConfigFromRaw)', () => {
  it('defaults to default when unset', () => {
    expect(resolveConfigFromRaw({}, '/tmp/output-style-config').outputStyle).toBe('default');
  });
  it.each([undefined, null, 42, [], {}, true])('keeps %j as default', (value) => {
    expect(
      resolveConfigFromRaw({ outputStyle: value }, '/tmp/output-style-config').outputStyle,
    ).toBe('default');
  });
  it.each(['default', 'concise', 'explanatory'])('keeps built-in %s', (style) => {
    expect(
      resolveConfigFromRaw({ outputStyle: style }, '/tmp/output-style-config').outputStyle,
    ).toBe(style);
  });
  it('normalizes built-in case and surrounding whitespace', () => {
    expect(
      resolveConfigFromRaw({ outputStyle: '  Concise ' }, '/tmp/output-style-config').outputStyle,
    ).toBe('concise');
    expect(
      resolveConfigFromRaw({ outputStyle: 'EXPLANATORY' }, '/tmp/output-style-config').outputStyle,
    ).toBe('explanatory');
  });
  it('trims whitespace and maps empty to default', () => {
    expect(
      resolveConfigFromRaw({ outputStyle: '  be terse  ' }, '/tmp/output-style-config').outputStyle,
    ).toBe('be terse');
    expect(
      resolveConfigFromRaw({ outputStyle: '   ' }, '/tmp/output-style-config').outputStyle,
    ).toBe('default');
    expect(
      resolveConfigFromRaw({ outputStyle: '' }, '/tmp/output-style-config').outputStyle,
    ).toBe('default');
  });
  it('keeps custom text at the limit and falls back to default past it', () => {
    const atLimit = 'x'.repeat(OUTPUT_STYLE_MAX_LENGTH);
    expect(
      resolveConfigFromRaw({ outputStyle: atLimit }, '/tmp/output-style-config').outputStyle,
    ).toBe(atLimit);
    expect(
      resolveConfigFromRaw(
        { outputStyle: 'x'.repeat(OUTPUT_STYLE_MAX_LENGTH + 1) },
        '/tmp/output-style-config',
      ).outputStyle,
    ).toBe('default');
  });
});

describe('output style normalization', () => {
  it('lowercases built-ins', () => {
    expect(normalizeOutputStyle('CONCISE')).toEqual({ ok: true, style: 'concise' });
    expect(normalizeOutputStyle(' Default ')).toEqual({ ok: true, style: 'default' });
  });
  it('preserves custom case', () => {
    expect(normalizeOutputStyle('Be Terse')).toEqual({ ok: true, style: 'Be Terse' });
  });
  it('rejects over-long custom text', () => {
    expect(normalizeOutputStyle('y'.repeat(OUTPUT_STYLE_MAX_LENGTH + 1))).toEqual({
      ok: false,
      reason: 'too-long',
    });
  });
  it('parseOutputStyle mirrors the same fallbacks', () => {
    expect(parseOutputStyle('explanatory')).toBe('explanatory');
    expect(parseOutputStyle(123)).toBe('default');
    expect(parseOutputStyle('z'.repeat(OUTPUT_STYLE_MAX_LENGTH + 1))).toBe('default');
  });
});

describe('output style prompt additions', () => {
  it('adds nothing for default or unset', () => {
    expect(outputStylePromptAddition('default')).toBe('');
    expect(outputStylePromptAddition(undefined)).toBe('');
    expect(outputStylePromptAddition('')).toBe('');
  });
  it('renders the fixed built-in texts', () => {
    expect(outputStylePromptAddition('concise')).toBe(CONCISE_OUTPUT_STYLE_PROMPT);
    expect(outputStylePromptAddition('Concise')).toBe(CONCISE_OUTPUT_STYLE_PROMPT);
    expect(outputStylePromptAddition('explanatory')).toBe(EXPLANATORY_OUTPUT_STYLE_PROMPT);
  });
  it('wraps custom text as a user-chosen style instruction', () => {
    expect(outputStylePromptAddition('be terse')).toBe(
      'Output style (chosen by the user): be terse',
    );
  });
  it('adds nothing for over-long custom text', () => {
    expect(outputStylePromptAddition('q'.repeat(OUTPUT_STYLE_MAX_LENGTH + 1))).toBe('');
  });
});

describe('output style config file round-trip', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), 'alran-output-style-'));
    file = join(root, 'config.yaml');
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads a persisted style back from config.yaml', () => {
    fs.writeFileSync(file, yaml.dump({ outputStyle: 'explanatory' }), { mode: 0o600 });
    expect(loadConfigFromFile(file, { dataDir: root }).outputStyle).toBe('explanatory');
  });
  it('defaults when the key is absent', () => {
    fs.writeFileSync(file, yaml.dump({ logLevel: 'debug' }), { mode: 0o600 });
    expect(loadConfigFromFile(file, { dataDir: root }).outputStyle).toBe('default');
  });
  it('keeps a custom style through a file round-trip', () => {
    const custom = 'answer like a patient tutor';
    fs.writeFileSync(file, yaml.dump({ outputStyle: custom }), { mode: 0o600 });
    expect(loadConfigFromFile(file, { dataDir: root }).outputStyle).toBe(custom);
  });
});

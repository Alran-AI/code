import { describe, expect, it, vi } from 'vitest';
import {
  CONCISE_OUTPUT_STYLE_PROMPT,
  EXPLANATORY_OUTPUT_STYLE_PROMPT,
  OUTPUT_STYLE_MAX_LENGTH,
} from '@alran/config';
import {
  applyOutputStyle,
  getOutputStylePromptAddition,
  TuiOutputStyleTooLongError,
  type TuiOutputStyleSetting,
} from '../../src/tui/controller/product/output-style-flow.js';

function makeSetting(initial: string | undefined) {
  let stored = initial;
  const setting: TuiOutputStyleSetting = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (style: string) => {
      stored = style;
      return stored;
    }),
  };
  return { setting, get: () => stored };
}

describe('applyOutputStyle', () => {
  it('shows the current style with no argument', async () => {
    const { setting } = makeSetting('concise');
    const result = await applyOutputStyle(setting, '');
    expect(result.hint).toContain('Output style: concise');
    expect(setting.write).not.toHaveBeenCalled();
  });
  it('reports default when no style was chosen', async () => {
    const { setting } = makeSetting('default');
    const result = await applyOutputStyle(setting, '   ');
    expect(result.hint).toContain('Output style: default');
    expect(result.hint).toContain('no style instruction added');
  });
  it('marks a custom current style as custom', async () => {
    const { setting } = makeSetting('be terse');
    const result = await applyOutputStyle(setting, '');
    expect(result.hint).toContain('Output style: be terse (custom)');
  });
  it.each(['default', 'concise', 'explanatory'])('sets the %s built-in', async (style) => {
    const { setting, get } = makeSetting('default');
    const result = await applyOutputStyle(setting, style);
    expect(get()).toBe(style);
    expect(result.hint).toContain(style === 'default' ? 'Output style: default' : `Output style set to ${style}`);
  });
  it('matches built-ins case-insensitively', async () => {
    const { setting, get } = makeSetting('default');
    const result = await applyOutputStyle(setting, 'Concise');
    expect(get()).toBe('concise');
    expect(result.hint).toContain('Output style set to concise');
  });
  it('sets custom free text, trimmed', async () => {
    const { setting, get } = makeSetting('default');
    const result = await applyOutputStyle(setting, '  answer like a tutor  ');
    expect(get()).toBe('answer like a tutor');
    expect(result.hint).toContain('(custom)');
  });
  it('accepts custom text at the length limit', async () => {
    const { setting, get } = makeSetting('default');
    const text = 'x'.repeat(OUTPUT_STYLE_MAX_LENGTH);
    await applyOutputStyle(setting, text);
    expect(get()).toBe(text);
  });
  it('rejects over-long custom text without writing', async () => {
    const { setting, get } = makeSetting('concise');
    await expect(
      applyOutputStyle(setting, 'x'.repeat(OUTPUT_STYLE_MAX_LENGTH + 1)),
    ).rejects.toBeInstanceOf(TuiOutputStyleTooLongError);
    expect(setting.write).not.toHaveBeenCalled();
    expect(get()).toBe('concise');
  });
  it('throws unavailable when the setting resolves undefined on read', async () => {
    const { setting } = makeSetting(undefined);
    await expect(applyOutputStyle(setting, '')).rejects.toThrow('unavailable');
  });
  it('throws unavailable when the setting resolves undefined on write', async () => {
    const setting: TuiOutputStyleSetting = {
      read: vi.fn(async () => 'default'),
      write: vi.fn(async () => undefined),
    };
    await expect(applyOutputStyle(setting, 'concise')).rejects.toThrow('unavailable');
  });
});

describe('getOutputStylePromptAddition', () => {
  it('returns the built-in addition for the persisted style', async () => {
    const { setting } = makeSetting('concise');
    expect(await getOutputStylePromptAddition(setting)).toBe(CONCISE_OUTPUT_STYLE_PROMPT);
  });
  it('returns the explanatory addition', async () => {
    const { setting } = makeSetting('explanatory');
    expect(await getOutputStylePromptAddition(setting)).toBe(EXPLANATORY_OUTPUT_STYLE_PROMPT);
  });
  it('wraps custom text as a user-chosen style instruction', async () => {
    const { setting } = makeSetting('be terse');
    expect(await getOutputStylePromptAddition(setting)).toBe(
      'Output style (chosen by the user): be terse',
    );
  });
  it('returns empty for default, absent setting, and read failure', async () => {
    expect(await getOutputStylePromptAddition(makeSetting('default').setting)).toBe('');
    expect(await getOutputStylePromptAddition(undefined)).toBe('');
    const failing: TuiOutputStyleSetting = {
      read: vi.fn(async () => {
        throw new Error('boom');
      }),
      write: vi.fn(async () => undefined),
    };
    expect(await getOutputStylePromptAddition(failing)).toBe('');
  });
});

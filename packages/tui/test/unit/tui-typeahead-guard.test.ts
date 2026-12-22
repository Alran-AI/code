import { describe, expect, it, vi } from 'vitest';

import { TuiPermissionPicker } from '../../src/tui/features/interaction/permission-picker.js';
import { guardTypeahead } from '../../src/tui/features/interaction/typeahead-guard.js';

const QUIET_MS = 600;

function guardedPrompt() {
  const decide = vi.fn();
  const stop = vi.fn();
  const picker = new TuiPermissionPicker(
    { requestId: 'r1', toolName: 'bash', toolInput: '{"command":"rm -rf build"}' },
    decide,
    stop,
  );
  let draft = '';
  let clock = 1_000;
  guardTypeahead(picker, {
    quietMs: QUIET_MS,
    keepText: (data) => {
      draft += data;
    },
    now: () => clock,
  });
  return {
    decide,
    draft: () => draft,
    wait: (ms: number) => {
      clock += ms;
    },
    press: (data: string) => picker.handleInput(data),
  };
}

describe('typeahead guard on a permission prompt', () => {
  it.each(['1', '2', '\r'])('does not let %j approve a prompt that just appeared', (key) => {
    const prompt = guardedPrompt();
    prompt.press(key);
    expect(prompt.decide).not.toHaveBeenCalled();
  });

  it('keeps every character of someone who goes on typing', () => {
    const prompt = guardedPrompt();
    for (const key of 'fix 1 test') {
      prompt.press(key);
      prompt.wait(200);
    }
    prompt.press('\r');
    expect(prompt.draft()).toBe('fix 1 test');
    expect(prompt.decide).not.toHaveBeenCalled();
  });

  it('answers as usual once the keyboard has been quiet', () => {
    const prompt = guardedPrompt();
    prompt.wait(QUIET_MS);
    prompt.press('1');
    expect(prompt.decide).toHaveBeenCalledWith('allowOnce');
    expect(prompt.draft()).toBe('');
  });

  it('lets Escape deny at once', () => {
    const prompt = guardedPrompt();
    prompt.press('\x1b');
    expect(prompt.decide).toHaveBeenCalledWith('deny');
  });
});

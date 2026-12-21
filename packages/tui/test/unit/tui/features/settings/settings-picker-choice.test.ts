import { describe, expect, it, vi } from 'vitest';
import { TuiSettingsPicker, type TuiSettingsChoice } from '../../../../../src/tui/features/settings/picker.js';

const values = [
  { value: 'default', label: 'Default' },
  { value: 'none', label: "Don't retry" },
  { value: 'infinite', label: 'Keep retrying' },
];

function makeChoice(overrides: Partial<TuiSettingsChoice> = {}): TuiSettingsChoice {
  return {
    id: 'rate-limit',
    label: 'Rate limit (429)',
    description: 'What happens after a request is rate limited.',
    values,
    read: async () => ({ value: 'default' }),
    write: async (value) => ({ value }),
    describeFailure: (action) => `${action} failed`,
    ...overrides,
  };
}

function makePicker(overrides: Partial<TuiSettingsChoice> = {}): TuiSettingsPicker {
  return new TuiSettingsPicker(
    'regular',
    () => true,
    () => undefined,
    { choices: [makeChoice(overrides)] },
  );
}

function render(picker: TuiSettingsPicker): string {
  return picker.render(100).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
}

// The mode rows come first; the choice row is the third row.
function focusChoiceRow(picker: TuiSettingsPicker): void {
  picker.handleInput('\u001b[B');
  picker.handleInput('\u001b[B');
}

describe('settings picker choice row', () => {
  it('cycles to the next value on confirm and writes it', async () => {
    const writes: string[] = [];
    const picker = makePicker({
      write: async (value) => {
        writes.push(value);
        return { value };
      },
    });
    await vi.waitFor(() => expect(render(picker)).toContain('Default'));

    focusChoiceRow(picker);
    picker.handleInput('\r');
    await vi.waitFor(() => expect(writes).toEqual(['none']));
    expect(render(picker)).toContain("Don't retry");
  });

  it('wraps from the last value back to the first', async () => {
    const writes: string[] = [];
    const picker = makePicker({
      read: async () => ({ value: 'infinite' }),
      write: async (value) => {
        writes.push(value);
        return { value };
      },
    });
    await vi.waitFor(() => expect(render(picker)).toContain('Keep retrying'));

    focusChoiceRow(picker);
    picker.handleInput('\r');
    await vi.waitFor(() => expect(writes).toEqual(['default']));
  });

  it('hides the row when no read is available', async () => {
    const picker = makePicker({ read: async () => undefined });
    await vi.waitFor(() => expect(render(picker)).not.toContain('Rate limit'));
  });
});

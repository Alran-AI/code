import { describe, expect, it, vi } from 'vitest';

import { TuiRateLimitPicker } from '../../../../../src/tui/features/settings/rate-limit-picker.js';
import { stripAnsi } from '../../../../../src/tui/rendering/text.js';

function build(overrides: Partial<ConstructorParameters<typeof TuiRateLimitPicker>[0]> = {}) {
  const read = vi.fn().mockResolvedValue('default');
  const save = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const requestRender = vi.fn();
  const picker = new TuiRateLimitPicker({ read, save, onClose, requestRender, ...overrides });
  return { picker, read, save, onClose, requestRender };
}

function rendered(picker: TuiRateLimitPicker): string {
  return stripAnsi(picker.render(100).join('\n'));
}

describe('TuiRateLimitPicker', () => {
  it('lists every behavior and marks the saved one', async () => {
    const { picker } = build();
    await vi.waitFor(() => expect(rendered(picker)).toContain('current'));

    const text = rendered(picker);
    expect(text).toContain('Provider errors');
    expect(text).toContain('Default');
    expect(text).toContain("Don't retry");
    expect(text).toContain('Retry once');
    expect(text).toContain('Keep retrying');
    // The cursor starts on the mode that is already saved.
    expect(text).toContain('› Default');
  });

  it('navigates with the arrow keys and wraps around', async () => {
    const { picker, requestRender } = build();
    await vi.waitFor(() => expect(rendered(picker)).toContain('current'));

    picker.handleInput('\u001b[B');
    expect(rendered(picker)).toContain("› Don't retry");
    expect(requestRender).toHaveBeenCalled();

    picker.handleInput('\u001b[B');
    expect(rendered(picker)).toContain('› Retry once');

    picker.handleInput('\u001b[B');
    expect(rendered(picker)).toContain('› Keep retrying');

    picker.handleInput('\u001b[B');
    expect(rendered(picker)).toContain('› Default');
  });

  it('saves the focused behavior and closes', async () => {
    const { picker, save, onClose } = build();
    await vi.waitFor(() => expect(rendered(picker)).toContain('current'));

    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());

    expect(save).toHaveBeenCalledWith('none');
  });

  it('closes without saving when the current mode is confirmed', async () => {
    const { picker, save, onClose } = build();
    await vi.waitFor(() => expect(rendered(picker)).toContain('current'));

    picker.handleInput('\r');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());

    expect(save).not.toHaveBeenCalled();
  });

  it('stays open and reports a failed save', async () => {
    const { picker, save, onClose } = build({ save: vi.fn().mockRejectedValue(new Error('nope')) });
    await vi.waitFor(() => expect(rendered(picker)).toContain('current'));

    picker.handleInput('\u001b[B');
    picker.handleInput('\r');
    await vi.waitFor(() => expect(rendered(picker)).toMatch(/Couldn.t save/));

    expect(onClose).not.toHaveBeenCalled();
  });
});

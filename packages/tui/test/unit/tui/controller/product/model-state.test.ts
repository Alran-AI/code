import { describe, expect, it, vi } from 'vitest';

import type { TuiModel } from '../../../../../src/runtime/port.js';
import {
  filterPickerModels,
  TuiModelState,
} from '../../../../../src/tui/controller/product/model-state.js';

function model(modelId: string, selected = false, extra: Partial<TuiModel> = {}): TuiModel {
  return {
    providerId: 'alran',
    modelId,
    displayName: modelId,
    selected,
    ...extra,
  };
}

describe('filterPickerModels', () => {
  it('hides retired models unless they are the selected one', () => {
    const models = [
      model('current'),
      model('old', false, { retired: true } as Partial<TuiModel>),
      model('active-old', true, { retired: true } as Partial<TuiModel>),
    ];
    expect(filterPickerModels(models).map((entry) => entry.modelId)).toEqual([
      'current',
      'active-old',
    ]);
    expect(filterPickerModels(models)[1]?.displayName).toContain('(retired · in use)');
  });

  it('leaves non-retired models untouched and handles an empty catalog', () => {
    const models = [model('current'), model('other')];
    expect(filterPickerModels(models)).toEqual(models);
    expect(filterPickerModels([])).toEqual([]);
  });
});

describe('TuiModelState', () => {
  it('restores a retired model that is still the selected one', async () => {
    const runtime = {
      listModels: vi.fn(async () => [
        model('current'),
        model('old', true, { retired: true } as Partial<TuiModel>),
      ]),
      selectModel: vi.fn(async () => true),
    };
    const state = new TuiModelState({
      runtime: runtime as never,
      currentSessionId: () => undefined,
      onChanged: vi.fn(),
    });
    await state.refresh();
    expect(state.selected()).toMatchObject({ modelId: 'old' });
  });

  it('restores the saved global effort on a fresh welcome screen', async () => {
    const runtime = {
      listModels: vi.fn(async () => [
        { ...model('byok-large-5', true), thinking: { effort: 'max' } },
      ]),
      selectModel: vi.fn(async () => true),
      getSession: vi.fn(),
    };
    const state = new TuiModelState({
      runtime,
      currentSessionId: () => undefined,
      onChanged: vi.fn(),
    });
    await state.refresh();
    expect(state.selectedEffort()).toBe('max');
    expect(runtime.getSession).not.toHaveBeenCalled();
    expect(runtime.selectModel).not.toHaveBeenCalled();
  });

  it('shows a recovered official model without inheriting legacy Session effort or saving the selection', async () => {
    const runtime = {
      listModels: vi.fn(async () => [model('Alran-M3', true)]),
      selectModel: vi.fn(async () => true),
      getSession: vi.fn(async () => ({
        sessionId: 'session-a',
        model: {
          providerId: 'custom_provider:alran-legacy',
          modelId: 'retired',
          thinking: { effort: 'high' },
        },
      })),
    };
    const state = new TuiModelState({
      runtime,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });
    await state.refresh('session-a');
    expect(state.selected()).toMatchObject({ providerId: 'alran', modelId: 'Alran-M3' });
    expect(state.selectedEffort()).toBeUndefined();
    expect(runtime.selectModel).not.toHaveBeenCalled();
  });
  it('does not let stale Session hydration overwrite a later user selection', async () => {
    let resolveHydration: ((models: TuiModel[]) => void) | undefined;
    const runtime = {
      listModels: vi.fn(
        async () =>
          await new Promise<TuiModel[]>((resolve) => {
            resolveHydration = resolve;
          }),
      ),
      selectModel: vi.fn(async () => true),
    };
    const state = new TuiModelState({
      runtime,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    const hydration = state.refresh('session-a');
    await vi.waitFor(() => expect(resolveHydration).toBeTypeOf('function'));
    await expect(state.select(model('Alran-M3'), 'session-a')).resolves.toMatchObject({
      status: 'selected',
    });
    resolveHydration?.([model('Alran-M2.7', true)]);
    await hydration;

    expect(state.selected()).toMatchObject({ modelId: 'Alran-M3', selected: true });
  });

  it('serializes rapid selections so Runtime and the status rail finish on the latest choice', async () => {
    const releases: Array<() => void> = [];
    const applied: string[] = [];
    const runtime = {
      listModels: vi.fn(async () => []),
      selectModel: vi.fn(
        async (selection: Pick<TuiModel, 'modelId'>) =>
          await new Promise<boolean>((resolve) => {
            releases.push(() => {
              applied.push(selection.modelId);
              resolve(true);
            });
          }),
      ),
    };
    const state = new TuiModelState({
      runtime: runtime as never,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    const first = state.select(model('Alran-M2.7'), 'session-a');
    const second = state.select(model('Alran-M3'), 'session-a');
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]?.();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]?.();
    await Promise.all([first, second]);

    expect(applied).toEqual(['Alran-M2.7', 'Alran-M3']);
    expect(state.selected()).toMatchObject({ modelId: 'Alran-M3', selected: true });
  });

  it('sends the chosen think effort and keeps it as the optimistic value', async () => {
    const runtime = {
      listModels: vi.fn(async () => []),
      selectModel: vi.fn(async () => true),
    };
    const state = new TuiModelState({
      runtime,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    await state.select(
      {
        providerId: 'custom_provider:byok',
        modelId: 'byok-large-5',
        thinking: { effort: 'max' },
      },
      'session-a',
    );

    expect(runtime.selectModel).toHaveBeenCalledWith(
      expect.objectContaining({ thinking: { effort: 'max' } }),
      'session-a',
    );
    expect(state.selectedEffort()).toBe('max');
    // The selection shape must not leak into the model roster type.
    expect(state.selected()).not.toHaveProperty('thinking');
  });

  it('restores the think effort from the Session echo on refresh', async () => {
    const runtime = {
      listModels: vi.fn(async () => [model('byok-large-5', true)]),
      selectModel: vi.fn(async () => true),
      getSession: vi.fn(async () => ({
        sessionId: 'session-a',
        model: { thinking: { effort: 'xhigh' } },
      })),
    };
    const state = new TuiModelState({
      runtime: runtime as never,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    await state.refresh('session-a');

    expect(runtime.getSession).toHaveBeenCalledWith('session-a');
    expect(state.selectedEffort()).toBe('xhigh');
  });

  it('keeps the last known effort when the Session echo fails', async () => {
    const runtime = {
      listModels: vi.fn(async () => [model('byok-large-5', true)]),
      selectModel: vi.fn(async () => true),
      getSession: vi.fn(async () => {
        throw new Error('session read failed');
      }),
    };
    const state = new TuiModelState({
      runtime: runtime as never,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    await state.select(
      { providerId: 'alran', modelId: 'byok-large-5', thinking: { effort: 'high' } },
      'session-a',
    );
    await state.refresh('session-a');

    expect(state.selected()).toMatchObject({ modelId: 'byok-large-5' });
    expect(state.selectedEffort()).toBe('high');
  });

  it('drops the effort once the Session is reset', async () => {
    const runtime = {
      listModels: vi.fn(async () => []),
      selectModel: vi.fn(async () => true),
    };
    const state = new TuiModelState({
      runtime,
      currentSessionId: () => 'session-a',
      onChanged: vi.fn(),
    });

    await state.select(
      { providerId: 'alran', modelId: 'Alran-M3', thinking: { effort: 'low' } },
      'session-a',
    );
    state.reset();

    expect(state.selectedEffort()).toBeUndefined();
  });
});

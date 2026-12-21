import type {
  AlranProviderView,
  AlranSaveProviderCandidateInput,
  AlranSaveProviderCandidateResult,
} from '../../../provider/contract.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { getKeybindings, Input, Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth } from '../../rendering/text.js';
import { sanitizeTuiUrl } from '../../rendering/url.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';

const FIELDS = ['API Key', 'Base URL', 'Models', 'Pricing', 'Alias', 'Test and save'] as const;
type PricingField = 'input' | 'output' | 'cache_read';
type ModelPricing = { input?: number; output?: number; cache_read?: number; cache_write?: number };

export class TuiProviderEditor implements Component, Focusable {
  private selected = 0;
  private editing = false;
  private readonly textInput = new Input({ prompt: '' });
  private readonly secretInput = new Input({ prompt: '', mask: '•' });
  private apiKey = '';
  private baseUrl: string;
  private modelIds: string[];
  private name: string;
  private readonly modelPricing = new Map<string, ModelPricing>();
  private pricingMode = false;
  private pricingModelIndex = 0;
  private pricingSelected = 0;
  private pricingEditing = false;
  private modelsEdited = false;
  private busy = false;
  private disposed = false;
  private status = '';
  private _focused = false;

  constructor(
    private readonly options: {
      readonly provider: AlranProviderView;
      readonly onSave: (
        input: AlranSaveProviderCandidateInput,
      ) => Promise<AlranSaveProviderCandidateResult>;
      readonly onSaved: (keyChanged: boolean) => void;
      readonly onCancel: () => void;
      readonly requestRender: () => void;
    },
  ) {
    this.baseUrl = options.provider.baseUrl ?? '';
    this.modelIds = options.provider.models.map((model) => model.modelId);
    this.name = options.provider.name;
    for (const model of options.provider.models) {
      if (model.cost) this.modelPricing.set(model.modelId, { ...model.cost });
    }
    this.textInput.onSubmit = (value) =>
      this.pricingEditing ? this.commitPricingField(value) : this.commitField(value);
    this.secretInput.onSubmit = (value) => this.commitField(value);
    this.textInput.onEscape = () =>
      this.pricingEditing ? this.cancelPricingField() : this.cancelField();
    this.secretInput.onEscape = () => this.cancelField();
  }

  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.syncFocus();
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    if (this.pricingMode) {
      this.handlePricingInput(data);
      this.options.requestRender();
      return;
    }
    if (this.editing) {
      (this.selected === 0 ? this.secretInput : this.textInput).handleInput(data);
    } else if (getKeybindings().matches(data, 'tui.select.cancel')) {
      this.options.onCancel();
    } else if (matchesKey(data, Key.up)) {
      this.selected = Math.max(0, this.selected - 1);
    } else if (matchesKey(data, Key.down) || matchesKey(data, 'tab')) {
      this.selected = (this.selected + 1) % FIELDS.length;
    } else if (matchesKey(data, Key.enter)) {
      if (this.selected === 5) void this.save();
      else if (this.selected === 3) this.enterPricingMode();
      else this.editField();
    }
    this.options.requestRender();
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    if (this.pricingMode) return this.renderPricing(width);
    const values = [
      this.apiKey
        ? 'Replacement entered'
        : this.options.provider.hasApiKey
          ? 'Saved key (unchanged)'
          : 'Not configured',
      sanitizeTuiUrl(this.baseUrl),
      this.modelIds.join(', ') || 'No models',
      'Configure per-model token rates',
      this.name,
      '',
    ];
    const rows = FIELDS.map((field, index) => {
      const label = `${this.selected === index ? '→ ' : '  '}${field}: ${sanitizeTerminalText(values[index] ?? '')}`;
      return this.selected === index ? chalk.hex(colors.signal)(label) : label;
    });
    return [
      chalk.bold.hex(colors.signal)(`Edit ${sanitizeTerminalText(this.options.provider.name)}`),
      chalk.hex(colors.muted)(
        'Changes apply to all models in this connection after a successful test.',
      ),
      '',
      ...rows,
      ...(this.editing
        ? ['', ...(this.selected === 0 ? this.secretInput : this.textInput).render(width)]
        : []),
      ...(this.selected === 2
        ? [chalk.hex(colors.dim)('Model IDs separated by commas; remove an ID to remove that model.')]
        : this.selected === 3
          ? [chalk.hex(colors.dim)('Set input, output and cache input prices in USD per MTok.')]
          : []),
      ...(this.status ? ['', chalk.hex(colors.error)(sanitizeTerminalText(this.status))] : []),
      '',
      chalk.hex(colors.dim)(
        this.busy
          ? 'Testing and saving…'
          : this.editing
            ? 'Enter keep change · Esc cancel edit'
            : '↑↓ move · Enter edit / pricing / save · Esc cancel',
      ),
    ].map((line) => truncateToWidth(line, Math.max(0, width), '…'));
  }

  private renderPricing(width: number): string[] {
    const modelId = this.modelIds[this.pricingModelIndex] ?? 'No models configured';
    const pricing = this.modelPricing.get(modelId);
    const values = [
      `Model: ${sanitizeTerminalText(modelId)}`,
      `Input ($/MTok): ${formatPrice(pricing?.input)}`,
      `Output ($/MTok): ${formatPrice(pricing?.output)}`,
      `Cache Input ($/MTok): ${formatPrice(pricing?.cache_read)}`,
    ];
    const rows = values.map((value, index) => {
      const label = (this.pricingSelected === index ? '→ ' : '  ') + value;
      return this.pricingSelected === index ? chalk.hex(colors.signal)(label) : label;
    });
    return [
      chalk.bold.hex(colors.signal)(`Pricing · ${sanitizeTerminalText(this.options.provider.name)}`),
      chalk.hex(colors.muted)(
        `${this.pricingModelIndex + 1} / ${Math.max(1, this.modelIds.length)} models`,
      ),
      '',
      ...rows,
      ...(this.pricingEditing ? ['', ...this.textInput.render(width)] : []),
      ...(this.status ? ['', chalk.hex(colors.error)(sanitizeTerminalText(this.status))] : []),
      '',
      chalk.hex(colors.dim)(
        this.pricingEditing
          ? 'Enter save price · Esc cancel edit'
          : '↑↓ select rate · ←→ select model · Enter edit · Esc back',
      ),
    ].map((line) => truncateToWidth(line, Math.max(0, width), '…'));
  }

  invalidate(): void {
    this.textInput.invalidate();
    this.secretInput.invalidate();
  }
  dispose(): void {
    this.disposed = true;
    this.apiKey = '';
    this.secretInput.setValue('');
    this.textInput.setValue('');
    this.pricingMode = false;
    this.pricingEditing = false;
    this.focused = false;
  }

  private editField(): void {
    this.editing = true;
    this.status = '';
    const values = ['', this.baseUrl, this.modelIds.join(', '), '', this.name, ''];
    const input = this.selected === 0 ? this.secretInput : this.textInput;
    input.setValue(values[this.selected] ?? '');
    input.moveCursorToEnd();
    this.syncFocus();
  }

  private commitField(value: string): void {
    const trimmed = value.trim();
    if (!trimmed) {
      this.status = 'A value is required. Press Esc to keep the saved value.';
      return;
    }
    if (this.selected === 0) this.apiKey = trimmed;
    if (this.selected === 1) {
      try {
        const url = new URL(trimmed);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
      } catch {
        this.status = 'Base URL must use http or https.';
        return;
      }
      this.baseUrl = trimmed;
    }
    if (this.selected === 2) {
      const ids = [
        ...new Set(
          trimmed
            .split(/[,\n]/u)
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ];
      if (!ids.length) {
        this.status = 'At least one model is required for the connection test.';
        return;
      }
      this.modelIds = ids;
      for (const modelId of this.modelPricing.keys()) {
        if (!ids.includes(modelId)) this.modelPricing.delete(modelId);
      }
      this.pricingModelIndex = Math.min(this.pricingModelIndex, Math.max(0, ids.length - 1));
      this.modelsEdited = true;
    }
    if (this.selected === 4) this.name = trimmed;
    this.cancelField();
  }

  private enterPricingMode(): void {
    if (this.modelIds.length === 0) {
      this.status = 'Add a model before configuring its prices.';
      return;
    }
    this.pricingModelIndex = Math.max(0, this.pricingModelIndex);
    this.pricingSelected = 0;
    this.pricingMode = true;
    this.status = '';
    this.syncFocus();
  }

  private handlePricingInput(data: string): void {
    if (this.pricingEditing) {
      this.textInput.handleInput(data);
      return;
    }
    if (getKeybindings().matches(data, 'tui.select.cancel')) {
      this.pricingMode = false;
      this.status = '';
      this.syncFocus();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.pricingSelected = Math.max(0, this.pricingSelected - 1);
    } else if (matchesKey(data, Key.down) || matchesKey(data, 'tab')) {
      this.pricingSelected = Math.min(3, this.pricingSelected + 1);
    } else if (this.pricingSelected === 0 && matchesKey(data, Key.left)) {
      this.pricingModelIndex =
        (this.pricingModelIndex - 1 + this.modelIds.length) % this.modelIds.length;
    } else if (this.pricingSelected === 0 && matchesKey(data, Key.right)) {
      this.pricingModelIndex = (this.pricingModelIndex + 1) % this.modelIds.length;
    } else if (matchesKey(data, Key.enter) && this.pricingSelected > 0) {
      this.beginPricingField();
    }
  }

  private beginPricingField(): void {
    const modelId = this.modelIds[this.pricingModelIndex];
    if (!modelId) return;
    const field = pricingFieldForSelection(this.pricingSelected);
    const value = this.modelPricing.get(modelId)?.[field];
    this.textInput.setValue(value === undefined ? '0' : String(value));
    this.textInput.moveCursorToEnd();
    this.pricingEditing = true;
    this.status = '';
    this.syncFocus();
  }

  private commitPricingField(value: string): void {
    const trimmed = value.trim();
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      this.status = 'Price must be a finite non-negative USD/MTok value.';
      return;
    }
    const modelId = this.modelIds[this.pricingModelIndex];
    if (!modelId) return;
    const field = pricingFieldForSelection(this.pricingSelected);
    this.modelPricing.set(modelId, {
      ...(this.modelPricing.get(modelId) ?? {}),
      [field]: parsed,
    });
    this.modelsEdited = true;
    this.cancelPricingField();
  }

  private cancelPricingField(): void {
    this.pricingEditing = false;
    this.textInput.setValue('');
    this.status = '';
    this.syncFocus();
  }

  private cancelField(): void {
    this.editing = false;
    this.secretInput.setValue('');
    this.status = '';
    this.syncFocus();
  }

  private async save(): Promise<void> {
    const provider = this.options.provider;
    const modelId =
      provider.models.find((model) => model.selected && this.modelIds.includes(model.modelId))
        ?.modelId ?? this.modelIds[0];
    if (!provider.configRevision || !modelId) {
      this.status = !modelId
        ? 'Add a model before testing and saving.'
        : 'Connection details are stale. Reopen /provider.';
      return;
    }
    if (!provider.hasApiKey && !this.apiKey) {
      this.status = 'API Key is required.';
      return;
    }
    this.busy = true;
    this.status = '';
    this.syncFocus();
    try {
      const result = await this.options.onSave({
        providerId: provider.providerId,
        expectedRevision: provider.configRevision,
        name: this.name,
        baseUrl: this.baseUrl,
        ...(provider.apiFormat ? { apiFormat: provider.apiFormat } : {}),
        ...(this.apiKey ? { apiKey: this.apiKey } : {}),
        ...(this.modelsEdited
          ? {
              models: this.modelIds.map((id) => {
                const pricing = this.modelPricing.get(id);
                return {
                  modelId: id,
                  ...(pricing
                    ? {
                        cost: {
                          input: pricing.input ?? 0,
                          output: pricing.output ?? 0,
                          cache_read: pricing.cache_read ?? 0,
                          ...(pricing.cache_write !== undefined
                            ? { cache_write: pricing.cache_write }
                            : {}),
                        },
                      }
                    : {}),
                };
              }),
            }
          : {}),
        modelId,
        saveAndUse: false,
      });
      if (this.disposed) return;
      if (!result.success)
        throw new Error(result.status?.lastErrorMessage ?? 'Connection test failed.');
      this.options.onSaved(Boolean(this.apiKey));
    } catch (error) {
      if (this.disposed) return;
      const message = formatTuiActionFailure(error, {
        summary: 'Changes were not saved. The previous connection remains in use.',
        nextStep: 'Check the connection and retry. If it changed elsewhere, reopen /provider.',
      });
      this.status = this.apiKey ? message.split(this.apiKey).join('[redacted]') : message;
    } finally {
      this.busy = false;
      this.syncFocus();
      if (!this.disposed) this.options.requestRender();
    }
  }

  private syncFocus(): void {
    this.secretInput.focused = this._focused && this.editing && !this.busy && this.selected === 0;
    this.textInput.focused =
      this._focused && !this.busy && (this.pricingEditing || (this.editing && this.selected !== 0));
  }
}


function pricingFieldForSelection(selection: number): PricingField {
  if (selection === 1) return 'input';
  if (selection === 2) return 'output';
  return 'cache_read';
}

function formatPrice(value: number | undefined): string {
  if (value === undefined) return 'not set';
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 6,
  }).format(value);
}

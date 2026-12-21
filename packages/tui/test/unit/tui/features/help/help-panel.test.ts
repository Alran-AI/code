import { describe, expect, it, vi } from 'vitest';

import {
  TuiHelpPanel,
  filterHelpCommands,
} from '../../../../../src/tui/features/help/panel.js';
import { stripAnsi } from '../../../../../src/tui/rendering/text.js';
import type { TuiCommand } from '../../../../../src/tui/commands/catalog.js';

function command(name: string, description: string): TuiCommand {
  return {
    name,
    description,
    category: 'Session',
    usage: `/${name}`,
  } as TuiCommand;
}

const COMMANDS: TuiCommand[] = [
  command('help', 'Show help and keyboard shortcuts'),
  command('clear', 'Clear the conversation'),
  command('model', 'Choose the model to use'),
  command('compact', 'Compact the conversation context'),
  command('theme', 'Choose a color theme'),
];

function renderText(panel: TuiHelpPanel, width = 100, height = 60): string {
  // The viewport scrolls the combined shortcuts + commands list; rendering at
  // a tall height shows the whole list so filtering assertions are stable.
  return stripAnsi(panel.renderViewport(width, height).join('\n'));
}

const TALL = 60;

function buildPanel(commands: readonly TuiCommand[] = COMMANDS) {
  const onCancel = vi.fn();
  const panel = new TuiHelpPanel({ commands, onCancel });
  return { panel, onCancel };
}

describe('filterHelpCommands', () => {
  it('returns the full list for an empty query', () => {
    expect(filterHelpCommands(COMMANDS, '')).toEqual(COMMANDS);
  });

  it('returns the full list for a whitespace-only query', () => {
    expect(filterHelpCommands(COMMANDS, '   ')).toEqual(COMMANDS);
  });

  it('matches by substring on the command name', () => {
    expect(filterHelpCommands(COMMANDS, 'mod').map((c) => c.name)).toEqual(['model']);
  });

  it('matches mid-word substrings', () => {
    expect(filterHelpCommands(COMMANDS, 'omp').map((c) => c.name)).toContain('compact');
  });

  it('is case-insensitive on the query', () => {
    expect(filterHelpCommands(COMMANDS, 'HELP').map((c) => c.name)).toEqual(['help']);
    expect(filterHelpCommands(COMMANDS, 'MoDeL').map((c) => c.name)).toEqual(['model']);
  });

  it('is case-insensitive on command text', () => {
    const upper = [command('UPPER', 'LOUD Description')];
    expect(filterHelpCommands(upper, 'upper')).toHaveLength(1);
    expect(filterHelpCommands(upper, 'loud')).toHaveLength(1);
  });

  it('matches by description text', () => {
    expect(filterHelpCommands(COMMANDS, 'color theme').map((c) => c.name)).toEqual(['theme']);
  });

  it('returns multiple matches in input order', () => {
    const names = filterHelpCommands(COMMANDS, 'conversation').map((c) => c.name);
    expect(names).toEqual(['clear', 'compact']);
  });

  it('returns an empty list when nothing matches', () => {
    expect(filterHelpCommands(COMMANDS, 'zzzz-nope')).toEqual([]);
  });

  it('does not substring-match across the name/description boundary', () => {
    // 'pS' would need to span "help Show"; the joined haystack has a space there.
    expect(filterHelpCommands(COMMANDS, 'pS')).toEqual(
      filterHelpCommands(COMMANDS, 'PS').filter((c) => c.name === 'compact'),
    );
  });

  it('trims surrounding whitespace in the query', () => {
    expect(filterHelpCommands(COMMANDS, '  model  ').map((c) => c.name)).toEqual(['model']);
  });
});

describe('TuiHelpPanel search interaction', () => {
  it('renders the search field and filters live as the user types', () => {
    const { panel } = buildPanel();
    panel.handleInput('m');

    const text = renderText(panel);
    expect(text).toContain('Search: m');
    expect(text).toContain('/model');
    // '/theme' substring would also match via 'the m'... assert the row, and
    // that a clearly non-matching command (/clear) is filtered out.
    expect(text).not.toContain('/clear');
  });

  it('closes on Esc when no search is active', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('\x1b');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('clears the search on Esc before closing', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('m');
    panel.handleInput('o');
    expect(renderText(panel)).toContain('/model');

    panel.handleInput('\x1b');
    expect(onCancel).not.toHaveBeenCalled();
    const cleared = renderText(panel);
    expect(cleared).toContain('/theme');
    expect(cleared).not.toContain('Search: mo');
  });

  it('closes on a second Esc after clearing', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('m');
    panel.handleInput('\x1b');
    panel.handleInput('\x1b');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('shows a single no-match line quoting the query with a clear hint', () => {
    const { panel } = buildPanel();
    for (const key of 'zzzz') panel.handleInput(key);

    const text = renderText(panel);
    expect(text).toContain('No commands match "zzzz"');
    expect(text).toContain('Esc clears the search');
    expect(text).not.toContain('/model');
  });

  it('filters by description text typed into the search field', () => {
    const { panel } = buildPanel();
    for (const key of 'color') panel.handleInput(key);

    const text = renderText(panel);
    expect(text).toContain('/theme');
    expect(text).not.toContain('/model');
  });

  it('closes on q when search is not active', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('q');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('keeps q as search text once searching (no close)', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('m');
    panel.handleInput('q');
    expect(onCancel).not.toHaveBeenCalled();
    expect(renderText(panel)).toContain('Search: mq');
  });

  it('closes on Enter when search is not active', () => {
    const { panel, onCancel } = buildPanel();
    panel.handleInput('\r');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('returns to the full list after deleting the query with backspace', () => {
    const { panel } = buildPanel();
    panel.handleInput('m');
    expect(renderText(panel)).not.toContain('/clear');

    panel.handleInput('\x7f');
    const text = renderText(panel);
    expect(text).toContain('/theme');
    expect(text).toContain('/model');
  });
});

describe('TuiHelpPanel rendering', () => {
  it('shows the one-line search field above the command list', () => {
    const { panel } = buildPanel();
    panel.handleInput('m');

    const lines = stripAnsi(panel.renderViewport(100, 60).join('\n')).split('\n');
    const searchIndex = lines.findIndex((line) => line.includes('Search:'));
    const commandIndex = lines.findIndex((line) => line.includes('/model'));
    expect(searchIndex).toBeGreaterThanOrEqual(0);
    expect(commandIndex).toBeGreaterThan(searchIndex);
  });

  it('renders the full command list with an empty query', () => {
    const { panel } = buildPanel();
    const text = renderText(panel);
    for (const name of ['help', 'clear', 'model', 'compact', 'theme']) {
      expect(text).toContain(`/${name}`);
    }
    expect(text).not.toContain('No commands match');
  });

  it('prompts to type to search in the footer while idle', () => {
    const { panel } = buildPanel();
    expect(renderText(panel)).toContain('type to search commands');
  });
});

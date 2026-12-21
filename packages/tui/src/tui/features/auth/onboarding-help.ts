import { panelLayout } from '../../widgets/panel-frame.js';
import { matchesKey } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';

export interface TuiOnboardingHelpOptions {
  /** Enter: leave the help page and continue with the guided setup. */
  readonly onContinue: () => void;
  /** Esc: skip the whole onboarding; the composer stays exactly as it was. */
  readonly onCancel: () => void;
}

interface HelpSection {
  readonly title: string;
  readonly lines: readonly { readonly command?: string; readonly text: string }[];
}

/**
 * The short help page that opens the first-run onboarding: what Alran Code is,
 * and the four moves a new user needs — sign in, pick a model, optionally add
 * a custom provider, then describe a task. Shown once at the first start and
 * reopenable anytime with `/welcome`. Enter continues to the guided setup;
 * Esc skips it and leaves the composer untouched.
 */
const SECTIONS: readonly HelpSection[] = [
  {
    title: 'Welcome',
    lines: [
      {
        text: 'Alran Code is a coding agent in your terminal. Describe what you want in plain words; Alran reads the workspace, edits files, and runs commands for you. The steps below take about a minute.',
      },
    ],
  },
  {
    title: '1 · Sign in',
    lines: [
      {
        command: '/login',
        text: 'Sign in with your Ottili account (browser or device code), or paste an Ottili API key. Welcome credit is included.',
      },
      {
        text: 'No Ottili account? Use your own provider instead — step 3, or skip for now and look around first.',
      },
    ],
  },
  {
    title: '2 · Pick a model',
    lines: [
      {
        command: '/model',
        text: 'Choose the model Alran answers with. Official Ottili models unlock after sign-in; your own providers appear here too.',
      },
    ],
  },
  {
    title: '3 · Your own provider (optional)',
    lines: [
      {
        command: '/provider',
        text: 'Connect OpenRouter, a known provider, or any OpenAI-compatible endpoint: name, URL, API key — models are imported for you.',
      },
    ],
  },
  {
    title: 'Then just type',
    lines: [
      { text: 'Describe your task and press Enter. Alran asks before anything risky unless you allow it.' },
      { command: '/help', text: 'Every command, searchable. /new starts a fresh session; /sessions resumes one. Reopen this page anytime with /welcome.' },
    ],
  },
];

export class TuiOnboardingHelp implements Component {
  readonly fullscreenViewport = true;
  readonly handlesViewportKeys = true;
  private scrollTop = 0;
  private viewportRows = 9;

  constructor(private readonly options: TuiOnboardingHelpOptions) {}

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, 'enter')) {
      this.options.onContinue();
      return;
    }
    if (matchesKey(data, 'up')) {
      this.scrollTop = Math.max(0, this.scrollTop - 1);
      return;
    }
    if (matchesKey(data, 'down')) {
      this.scrollTop += 1;
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollTop = Math.max(0, this.scrollTop - this.pageStep());
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollTop += this.pageStep();
    }
  }

  invalidate(): void {
    // Static content; nothing to invalidate.
  }

  render(width: number): string[] {
    return this.renderViewport(width, 20);
  }

  renderViewport(width: number, height: number): string[] {
    const content = this.renderContent(width);
    const layout = panelLayout(width, height, this.footer());
    const visibleRows = Math.max(1, layout.bodyHeight);
    this.viewportRows = Number.isFinite(visibleRows) ? visibleRows : content.length;
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, Math.max(0, content.length - visibleRows)));
    const visible = content.slice(this.scrollTop, this.scrollTop + visibleRows);
    return panelLayout(width, height, this.footer()).render({
      title: 'Welcome to Alran Code',
      body: visible,
    });
  }

  private footer(): string {
    return '↑↓ / PgUp / PgDn scroll · Enter continue · Esc skip';
  }

  private pageStep(): number {
    return Math.max(1, this.viewportRows - 1);
  }

  private renderContent(width: number): string[] {
    const contentWidth = Math.max(1, width - 4);
    const lines: string[] = [];
    SECTIONS.forEach((section, sectionIndex) => {
      if (sectionIndex > 0) lines.push('');
      lines.push(`  ${chalk.bold.hex(colors.signal)(sanitizeTerminalText(section.title))}`);
      for (const line of section.lines) {
        const prefix = line.command ? `    ${chalk.hex(colors.signal)(line.command)}  ` : '    ';
        const available = Math.max(1, contentWidth - 4 - (line.command ? line.command.length + 2 : 0));
        const wrapped = wrapTextWithAnsi(sanitizeTerminalText(line.text), available);
        wrapped.forEach((wrappedLine, index) => {
          const row = index === 0 ? `${prefix}${chalk.hex(colors.text)(wrappedLine)}` : `    ${' '.repeat(line.command ? line.command.length + 2 : 0)}${chalk.hex(colors.text)(wrappedLine)}`;
          lines.push(truncateToWidth(row, contentWidth, '…'));
        });
      }
    });
    return lines;
  }
}

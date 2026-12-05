import { InvalidArgumentError, Option, type Command } from 'commander';
import { parseHeadlessModelOverride } from '../headless/model-selection.js';
import type { TuiMode } from '../tui/engine/public.js';
import { parseTuiStartupEnvironment } from './environment.js';
import type { TuiBuildEnvironment } from '../auth/environment.js';
import type { AlranContextMode } from '@alran/protocol/local';
import {
  applySystemPromptCliOptions,
  resolveSystemPromptOverrides,
  type RawSystemPromptOptions,
  type SystemPromptOverrides,
} from './system-prompt-options.js';

const RETIRED_TOP_LEVEL_COMMAND_NAMES = new Set(['git', 'changes', 'projects']);

export interface TuiInteractiveLaunchRequest {
  readonly initialPrompt?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly showSessionPicker?: boolean;
  readonly continueLatestSession?: boolean;
  readonly workspaceDir?: string;
  readonly resumeDraftAfterLogin?: boolean;
  readonly tuiMode?: TuiMode;
  readonly contextMode?: AlranContextMode;
  /** `--ptc`: Programmatic Tool Calling for new Sessions in this process only. */
  readonly ptc?: boolean;
  /** `--rate-limit <mode>`: behavior for provider throttling (429) and server errors (5xx). */
  readonly rateLimit?: string;
  readonly lane?: string;
  readonly systemPromptOverrides?: SystemPromptOverrides;
  /** Link display name for this session (--link-name); overrides config. */
  readonly linkName?: string;
}

export interface RawTuiInteractiveOptions extends RawSystemPromptOptions {
  readonly model?: string;
  readonly session?: string | boolean;
  readonly continue?: boolean;
  readonly resume?: string;
  readonly tuiMode?: TuiMode;
  readonly mode?: string;
  readonly ptc?: boolean;
  readonly rateLimit?: string;
  readonly lane?: string;
  readonly env?: TuiBuildEnvironment;
  /** Link display name for this session (--link-name); overrides config. */
  readonly linkName?: string;
}

export const RATE_LIMIT_CLI_MODES = ['default', 'none', 'once', 'infinite'] as const;

function parseRateLimitModeOption(value: string): string {
  if ((RATE_LIMIT_CLI_MODES as readonly string[]).includes(value)) return value;
  throw new InvalidArgumentError(`Rate-limit mode must be one of: ${RATE_LIMIT_CLI_MODES.join(', ')}.`);
}

export function applyInteractiveCliContract(
  command: Command,
  options: { readonly allowStartupEnvironmentSelection?: boolean } = {},
): Command {
  const configured = command
    .argument('[prompt]', 'task to execute in the interactive TUI')
    .addOption(new Option('-m, --model <provider/model>', 'select the model for this Session only'))
    .addOption(new Option('--lane <lane>', 'managed backend lane for test or staging builds'))
    .addOption(
      new Option('--session [id]', 'open a Session by id, or browse Sessions when id is omitted'),
    )
    .addOption(new Option('-c, --continue', 'continue the latest Session in the current workspace'))
    .addOption(
      new Option('--tui-mode <mode>', 'TUI mode: regular (default) or fullscreen').argParser(
        parseTuiMode,
      ),
    )
    .addOption(
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(
      new Option(
        '--ptc',
        'use Programmatic Tool Calling (run_code) for Sessions this process creates or compacts; config.yaml is unchanged',
      ),
    )
    .addOption(
      new Option(
        '--rate-limit <mode>',
        'what happens after provider throttling (429) or server errors (5xx): default, none, once, or infinite; config.yaml is unchanged',
      ).argParser(parseRateLimitModeOption),
    )
    .addOption(new Option('--resume <id>').hideHelp())
    .addOption(new Option('--link-name <name>', 'Link display name for this session (overrides config)'));
  applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
  if (options.allowStartupEnvironmentSelection) {
    configured.addOption(
      new Option(
        '--env <environment>',
        'startup environment for the internal package: test, staging (pre), or prod',
      ).argParser(parseStartupEnvironmentOption),
    );
  }
  return configured;
}

export function resolveInteractiveLaunchRequest(
  prompt: string | undefined,
  commandOptions: RawTuiInteractiveOptions,
): TuiInteractiveLaunchRequest {
  if (prompt && RETIRED_TOP_LEVEL_COMMAND_NAMES.has(prompt)) {
    throw new Error('too many arguments');
  }
  const explicitSessionId =
    typeof commandOptions.session === 'string' ? commandOptions.session.trim() : undefined;
  const compatibilitySessionId = commandOptions.resume?.trim();
  const showSessionPicker = commandOptions.session === true;
  const requestedModes = [
    Boolean(explicitSessionId || showSessionPicker),
    Boolean(compatibilitySessionId),
    commandOptions.continue === true,
  ].filter(Boolean).length;
  if (requestedModes > 1) {
    throw new Error('--session, --continue, and --resume cannot be combined');
  }
  if (
    commandOptions.mode === 'lightweight' &&
    (explicitSessionId || compatibilitySessionId || showSessionPicker || commandOptions.continue)
  ) {
    throw new Error('--mode lightweight requires a new Session');
  }
  const sessionId = explicitSessionId || compatibilitySessionId;
  const model = commandOptions.model?.trim();
  if (commandOptions.model !== undefined) {
    parseHeadlessModelOverride(model ?? '');
    if (showSessionPicker) {
      throw new Error(
        '--model requires a Session id with --session; use --session <id> or --continue.',
      );
    }
  }
  const systemPromptOverrides = resolveSystemPromptOverrides(commandOptions);
  return {
    ...(prompt ? { initialPrompt: prompt } : {}),
    ...(model ? { model } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(showSessionPicker ? { showSessionPicker: true } : {}),
    ...(commandOptions.continue ? { continueLatestSession: true } : {}),
    ...(commandOptions.tuiMode ? { tuiMode: commandOptions.tuiMode } : {}),
    ...(commandOptions.mode === 'lightweight' ? { contextMode: 'lightweight' as const } : {}),
    ...(commandOptions.ptc === true ? { ptc: true } : {}),
    ...(commandOptions.rateLimit ? { rateLimit: commandOptions.rateLimit } : {}),
    ...(commandOptions.lane ? { lane: commandOptions.lane } : {}),
    ...(systemPromptOverrides ? { systemPromptOverrides } : {}),
    ...(commandOptions.linkName?.trim() ? { linkName: commandOptions.linkName.trim() } : {}),
  };
}

export function applyExecCliContract(command: Command): Command {
  const configured = command
    .argument('[prompt]', 'task to execute')
    .addOption(new Option('--input <source>', 'read explicit input; only "-" is supported'))
    .addOption(new Option('--input-format <format>', 'input format: text or json').default('text'))
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(
      new Option('--file <path>', 'attach a file (repeatable)')
        .argParser(collectOptionValue)
        .default([]),
    )
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'))
    .addOption(
      new Option('--mode <mode>', 'Context mode: standard (default) or lightweight').argParser(
        parseContextMode,
      ),
    )
    .addOption(
      new Option('--prompt-mode <mode>', 'Prompt mode: tui, coding, or work')
        .choices(['tui', 'coding', 'work'])
        .default('tui'),
    )
    .addOption(new Option('--session <id>', 'run in an existing active Session'))
    .addOption(new Option('--continue', 'continue the latest active Session in --cwd'))
    .addOption(
      new Option(
        '--ptc',
        'use Programmatic Tool Calling (run_code) for Sessions this process creates or compacts; config.yaml is unchanged',
      ),
    )
    .addOption(
      new Option(
        '--rate-limit <mode>',
        'what happens after provider throttling (429) or server errors (5xx): default, none, once, or infinite; config.yaml is unchanged',
      ).argParser(parseRateLimitModeOption),
    )
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--link-name <name>', 'Link display name for this run (overrides config)'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option(
        '--diagnostics-dir <path>',
        'save bounded execution diagnostics to a fresh directory',
      ),
    )
    .addOption(
      new Option(
        '--output-schema <schema>',
        'JSON Schema file or inline object for the final answer',
      ),
    )
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final agent message to a file'),
    );
  return applySystemPromptCliOptions(configured);
}

export function applyExecReviewCliContract(command: Command): Command {
  const configured = command
    .addOption(new Option('--cwd <path>', 'workspace directory'))
    .addOption(new Option('--model <provider/model>', 'override the model for this Run only'))
    .addOption(new Option('--effort <level>', 'override the reasoning effort for this Run only'))
    .addOption(
      new Option('--config <path>', 'use an explicit Runtime config file for this process'),
    )
    .addOption(
      new Option(
        '--permission <policy>',
        'permission policy: smart, full, or off (ask requires TUI/ACP)',
      ).default('smart'),
    )
    .addOption(new Option('--timeout <duration>', 'Run timeout, for example 30s or 2m'))
    .addOption(new Option('--max-steps <count>', 'maximum assistant steps'))
    .addOption(new Option('--output-format <format>', 'output format: text, json, or stream-json'))
    .addOption(
      new Option('-o, --output-last-message <path>', 'write the final review result to a file'),
    );
  return applySystemPromptCliOptions(configured).allowExcessArguments(false).showHelpAfterError();
}

function parseTuiMode(value: string): TuiMode {
  if (value === 'regular' || value === 'fullscreen') return value;
  throw new InvalidArgumentError('TUI mode must be regular or fullscreen');
}

function parseContextMode(value: string): AlranContextMode {
  if (value === 'standard' || value === 'lightweight') return value;
  throw new InvalidArgumentError('mode must be standard or lightweight');
}

function parseStartupEnvironmentOption(value: string): TuiBuildEnvironment {
  try {
    return parseTuiStartupEnvironment(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}

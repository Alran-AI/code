import { getShellConfig } from '@earendil-works/pi-coding-agent/shell';
import type { ToolDefinition } from '@alran/agent-core/tools';
import { Clone, Type } from '@sinclair/typebox';

import { LocalBashToolDef } from './builtin-defs.js';
import {
  DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS,
  DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS,
  MAX_FOREGROUND_BASH_TIMEOUT_SECONDS,
  MAX_MANAGED_BASH_TIMEOUT_SECONDS,
} from './local-bash-timing.js';

export interface LocalBashTurnCapabilities {
  readonly background: boolean;
  /** Frozen for this Turn's model guidance; execution reads the live host policy. */
  readonly nativeDelete?: boolean;
  readonly shell: ReturnType<typeof getShellConfig>['type'] | 'unavailable';
}

export function resolveLocalBashShell(): LocalBashTurnCapabilities['shell'] {
  try {
    return getShellConfig().type;
  } catch {
    return 'unavailable';
  }
}

/** A fresh definition for the final admitted Turn inventory. */
export function createLocalBashToolDefinition(
  capabilities: LocalBashTurnCapabilities,
): ToolDefinition {
  const base = Clone(LocalBashToolDef.schema);
  const schema = capabilities.background ? base : Type.Omit(base, ['run_in_background']);
  schema.properties.timeout.description = capabilities.background
    ? `Seconds until the command is stopped, at most ${MAX_MANAGED_BASH_TIMEOUT_SECONDS}s. Default: ${MAX_MANAGED_BASH_TIMEOUT_SECONDS}s; in the background BASH_DEFAULT_BACKGROUND_TIMEOUT_MS if set, or 1 hour.`
    : `Timeout in seconds. Foreground: default ${DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS}s; values above ${MAX_FOREGROUND_BASH_TIMEOUT_SECONDS}s are capped.`;
  return {
    ...LocalBashToolDef,
    schema,
    description: `${LocalBashToolDef.description}\n\n${renderBashUsage(capabilities)}`,
  };
}

function renderBashUsage(capabilities: LocalBashTurnCapabilities): string {
  return [
    ...(capabilities.background
      ? [
          `- A command that runs longer than ${DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS / 1000}s goes on in the background and returns a task_id; do not start it again. You are resumed when it is done; task_output shows the output so far.`,
        ]
      : ['- This turn supports foreground execution only.']),
    ...shellRules(capabilities.shell),
    ...deletionRules(capabilities.nativeDelete === true),
  ].join('\n');
}

function deletionRules(nativeDelete: boolean): string[] {
  if (nativeDelete) return [];
  return [
    '- Delete with one top-level `rm -- <path> ...`; the runtime makes it recoverable. Do not get around that with a path to a delete command or a script. If it fails, report it instead of falling back to permanent deletion.',
  ];
}

function shellRules(shell: LocalBashTurnCapabilities['shell']): string[] {
  if (shell === 'unavailable')
    return [
      '- No local shell was resolved. Do not assume Bash or PowerShell syntax is executable.',
    ];
  if (shell === 'bash')
    return [
      '- Shell: Bash.',
    ];
  if (shell === 'sh')
    return [
      '- Shell: POSIX sh, without arrays, [[ ... ]] and process substitution.',
    ];
  return [
    shell === 'pwsh'
      ? '- Selected shell: PowerShell 7 (pwsh). Pipeline-chain operators && and || are supported; use PowerShell quoting and variable syntax.'
      : '- Selected shell: Windows PowerShell 5.1. The && and || operators are unsupported; use separate statements and explicit success checks.',
    '- Use $env:VAR and single quotes for literals/regex. Do not use Bash export, /dev/null, heredocs, sed -i, or backslash quoting. Do not wrap ordinary commands in powershell -Command or cmd /c.',
    "- Start multi-statement scripts with $ErrorActionPreference = 'Stop'. Check $LASTEXITCODE after native programs, or enable $PSNativeCommandUseErrorActionPreference when available.",
    `- Prefer dedicated file tools. If shell file I/O is necessary, specify UTF-8 and avoid Get-Content | ... | Set-Content editing pipelines.${
      shell === 'powershell'
        ? ' PowerShell 5.1 -Encoding UTF8 writes a BOM.'
        : ' PowerShell 7 defaults to UTF-8 without BOM.'
    }`,
    '- If a CLI is missing, check .cmd/.ps1 wrappers. Change strategy after repeated syntax failures.',
  ];
}

import { matchTuiCommandInput, type TuiCommand } from './catalog.js';
import { parseTuiBashInput } from './bash-input.js';

export type TuiComposerInputIntentKind =
  | 'empty'
  | 'prompt'
  | 'bash'
  | 'command'
  | 'command-arguments'
  | 'skill'
  | 'skill-instructions'
  | 'unknown-command';

export interface TuiComposerInputIntent {
  readonly kind: TuiComposerInputIntentKind;
  readonly token?: string;
}

/**
 * A bare `/token` that matches no command or Skill. Enter still sends it to
 * the model as a prompt (the long-standing behavior, so pasted examples and
 * non-English prompts starting with `/` keep working); the Composer just
 * labels the draft honestly instead of presenting it as a known command.
 */
export function isTuiUnknownSlashToken(input: string): boolean {
  const token = input.trim().split(/\s+/u, 1)[0] ?? '';
  return token.startsWith('/') && token.length > 1 && !token.slice(1).includes('/');
}

/**
 * Classify the composer draft. `commands` drives how a known command or Skill
 * is presented; `knownCommands` (defaulting to `commands`) is the wider set of
 * names the user can legitimately type, including commands without a local
 * handler whose input Enter sends as a prompt — only a bare `/token` matching
 * none of those is labeled an unknown command.
 */
export function resolveTuiComposerInputIntent(
  input: string,
  commands: readonly TuiCommand[],
  knownCommands: readonly TuiCommand[] = commands,
): TuiComposerInputIntent {
  if (!input.trim()) return { kind: 'empty' };
  if (parseTuiBashInput(input)) return { kind: 'bash' };
  const match = matchTuiCommandInput(input, commands);
  if (!match) {
    if (!isTuiUnknownSlashToken(input)) return { kind: 'prompt' };
    const token = input.trim().split(/\s+/u, 1)[0];
    // A known command name with rejected arguments stays a prompt (Enter
    // sends it to the model on purpose); only a token matching nothing —
    // no command and no Skill — is flagged as unknown.
    const tokenMatch = matchTuiCommandInput(token, knownCommands);
    return tokenMatch ? { kind: 'prompt' } : { kind: 'unknown-command', token };
  }
  const skill = match.source.invocationKind === 'skill';
  return {
    kind: skill
      ? match.args
        ? 'skill-instructions'
        : 'skill'
      : match.args
        ? 'command-arguments'
        : 'command',
    token: match.token,
  };
}
